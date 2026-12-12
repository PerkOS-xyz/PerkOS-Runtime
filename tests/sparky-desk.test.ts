import { linkComputers } from './link-fixture'
import * as projectFolderClone from '../src/main/core/project-folder-clone'
import { projectDestination } from '../src/main/core/project-folder-preview'
import { linkCall, linkGrants } from '../src/main/link-permission'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sparkyChatId } from '../src/shared/chats'
import { FINISH_LINKED_REPLACEMENT, FINISH_REVIEW, homeProposalBrief, parseProposal, proposalBrief, splitProposal, proposalDecision, taskNameRule, taskScopeRules } from '../src/shared/sparky-proposal'
import { LINK_ACTIONS, type ChatMessage, type CoreEvent, type ReviewRecord, type RuntimeStatus, type Task } from '../src/shared/contract'
import { reviewDeliveryRevision } from '../src/shared/review'
import { FOLDER_DELIVERY_FILES } from '../src/shared/folder-delivery'
import { buildApi } from '../src/shared/client'
import { waitingForSparky } from '../src/shared/sparky-recovery'
import { sparkyOf } from '../src/shared/setup'
import { ROUTER_STATUS_MAX_AGE_MS, ROUTING_VERSION, type RouterStatus } from '../src/shared/routing'
import { AT_THE_WINDOW, BY_ITSELF } from '../src/shared/initiator'
import { ASKED_AGAIN } from '../src/shared/sparky-notes'
import type { WorkloadCharts } from '../src/shared/sparky-workload'
import { type ApiHost, COORDINATOR_NOT_THE_PERSON, createApi, NOT_AT_THE_WINDOW, NOT_FROM_A_DEVICE } from '../src/main/api'
import { activeMergeStalls, MergeStallWatch } from '../src/main/merge-stall'
import { overview } from '../src/coordinator/overview'
import { Bots } from '../src/main/core/bots'
import { Brakes } from '../src/main/core/brakes'
import { Chats } from '../src/main/core/chats'
import { LiveTurns } from '../src/main/core/live'
import { Log } from '../src/main/core/log'
import { Coordinator } from '../src/main/core/coordinator'
import { Knowledge } from '../src/main/core/knowledge'
import { Orgs } from '../src/main/core/orgs'
import { OplogSync } from '../src/main/core/oplog-sync'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { Repair } from '../src/main/core/repair'
import { Roster } from '../src/main/core/roster'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Scheduler } from '../src/main/core/scheduler'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { assignments, checkActions } from '../src/main/core/sparky-proposals'
import { SparkyRequests } from '../src/main/core/sparky-requests'
import { retrySource, taskStop } from '../src/main/core/task-stop'
import { reviewSource, Work } from '../src/main/core/work'
import * as git from '../src/main/core/git'
import { Desks } from '../src/main/plugins/desks'
import * as router from '../src/main/plugins/router'
import type { PullRequests } from '../src/main/core/ship'
import { setDailyHour, watchDigest } from '../src/main/digest'
import { Milestones, watchMilestones } from '../src/main/milestones'
import { RemoteAccess } from '../src/main/remote'
import { freePort } from './free-port'
import { projectWithCheckout, sharedData, testCheckout } from './shared-data'
import { MAIN_THREAD_BUSY } from '../src/shared/main-thread'
import { MERGE_CARD_CONFLICT } from '../src/shared/review-exits'

// These integration fixtures start real local stores, workers and linked peers.
vi.setConfig({ testTimeout: 30_000 })

let dataDir: string
let requests: RuntimeChatRequest[]
let answer: string | ((request: RuntimeChatRequest) => string)
let contextWindow: number | undefined

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-sparky-desk-'))
  requests = []
  contextWindow = undefined
  answer = 'TASK-1 waits on its checks: press Send back with a note.'
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(dataDir, { recursive: true, force: true })
})

const echo: BotRuntime = {
  id: 'echo',
  contextWindow: () => contextWindow,
  status: async () => ({ id: 'echo', label: 'Echo', where: 'In the test', local: true, state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    requests.push(request)
    yield { type: 'text', delta: typeof answer === 'string' ? answer : answer(request) }
  },
}

/** @param lead - with the coordinator, whose settled messages the chat reads. */
async function core(lead = false, testDataDir = dataDir, pullRequests?: PullRequests, keepRuntime = false,
  github: (args: string[]) => Promise<string> = async () => { throw new Error('Fake GitHub: unexpected call') },
): Promise<Context> {
  const ctx = new Context()
  const dataDir = testDataDir
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(ProjectChat)
  if (lead) {
    await ctx.plugin(Work, {
      github,
      dataDir, pullRequests, reviewSpacingMs: 0,
    })
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
  }
  await ctx.plugin(SparkyDesk, { dataDir, batchMs: 10, gapMs: 250 })
  ctx.effect(() => ctx.runtimes.add(echo))
  const sparky = sparkyOf(ctx.bots.list())
  if (sparky === undefined) throw new Error('Sparky is missing.')
  if (!keepRuntime) ctx.bots.update(sparky.id, { runtime: 'echo' })
  return ctx
}

const signedOut: RuntimeStatus = {
  id: 'subscription', label: 'Test Assistant', where: 'Using your plan', local: false, subscription: true,
  state: 'needs-setup', detail: 'Sign in to Test Assistant to use your plan.',
  models: ['plan-model'], defaultModel: 'plan-model', actions: [{ id: 'login', label: 'Sign in' }],
  cli: { installed: true, signedIn: false, connected: true, login: 'login' },
}

it.each(['ready', 'failed'] as const)('offers checkout setup, waits for desktop Do it, and reports %s in chat', async state => {
  let finishClone = () => {}
  const cloning = new Promise<void>(resolve => { finishClone = resolve })
  const clone = vi.spyOn(projectFolderClone, 'cloneProjectFolder').mockImplementation(async (_proposal, staging, _signal, progress) => {
    if (state === 'failed') throw new projectFolderClone.FolderCloneError('sign-in')
    progress('Receiving objects', 25)
    progress('Receiving objects', 26)
    progress('Receiving objects', 50)
    await cloning
    testCheckout(staging, join(staging, 'checkout'), 'https://github.com/cafe/website.git')
  })
  const ctx = await core()
  try {
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', dataDir)
    const repository = { owner: 'cafe', name: 'website', revision: 1 }
    const destination = projectDestination(repository)
    ctx.nodes.rename('Omarchy')
    const sparky = sparkyOf(ctx.bots.list())!
    const peer = 'source-computer'
    const remoteHost: ApiHost = { local: false, peer, pickFolder: async () => undefined, openExternal: async () => undefined }
    const desktop = createApi(ctx, { ...remoteHost, asking: AT_THE_WINDOW }).handlers
    const agent = createApi(ctx, { ...remoteHost, asking: { for: { kind: 'agent', agentId: 'agent' } } }).handlers
    linkGrants.set(ctx.root, node => node === peer ? {
      projects: 'all', agents: 'all', may: [...LINK_ACTIONS],
      givenAt: Date.now(), givenBy: 'person', completed: 0,
    } : undefined)
    await desktop['projects.adopt']!({ id: 'cafe-project', name: 'Coffee shop', repository })
    const history = () => ctx.sparkyDesk.chatHistory(sparky.id, false, true)
    await vi.waitFor(() => expect(history().at(-1)?.card).toMatchObject({ kind: 'proposal', folderProjectId: 'cafe-project' }))
    expect(ctx.projects.project('cafe-project')?.folder).toBeUndefined()
    const words = state === 'ready' ? 'work on this project from Omarchy' : 'Bring the Coffee shop project to this computer.'
    const wrongTarget = await desktop['chats.send']!(sparky.id, 'work on this project from Studio', 'wrong-target') as { turnId: string }
    await vi.waitFor(() => expect(history().find(message => message.id === wrongTarget.turnId)).toMatchObject({
      content: 'Open Sparky’s chat on Studio to set up the project there.',
    }))
    expect(history().find(message => message.id === wrongTarget.turnId)?.card).toBeUndefined()
    const { turnId } = await desktop['chats.send']!(sparky.id, words, 'request-folder') as { turnId: string }
    await vi.waitFor(() => expect(history().at(-1)).toMatchObject({
      id: turnId, card: { intro: 'Set up Coffee shop on Omarchy.', available: true, buttonOnly: true, folderProjectId: 'cafe-project',
        rows: [{ label: 'Clone cafe/website', details: [destination, expect.stringContaining('free on')] }] },
    }))
    expect(history().find(message => message.id !== turnId && message.card?.kind === 'proposal')?.card).toMatchObject({ available: false })
    expect(ctx.projects.project('cafe-project')?.folder).toBeUndefined()
    expect(clone).not.toHaveBeenCalled()
    expect(() => agent['projects.folderDecide']!('cafe-project', turnId, true)).toThrow()
    await desktop['projects.folderDecide']!('cafe-project', turnId, true)
    expect(history().find(message => message.id === 'result-' + turnId)?.content).toBe('Checking the folder for Coffee shop.')
    const updates = () => history().filter(message => message.replyTo === turnId).map(message => message.content)
    if (state === 'ready') {
      await vi.waitFor(() => expect(updates()).toEqual([
        'Cloning the repository for Coffee shop.', 'Coffee shop: Receiving objects (25%).', 'Coffee shop: Receiving objects (50%).',
      ]))
      expect(ctx.projects.projectFolderJob('cafe-project')?.state).toBe('cloning')
      finishClone()
    }
    const outcome = state === 'ready' ? `Folder set to ${destination}.`
      : `Folder setup failed. Sign in to GitHub on ${ctx.nodes.self().name}`
    await vi.waitFor(() => expect(history().at(-1)).toMatchObject({
      role: 'assistant', replyTo: turnId, content: expect.stringContaining(outcome),
    }), { timeout: 12_000 })
    if (state === 'ready') expect(updates().slice(-2)).toEqual([
      'Verifying the checkout for Coffee shop.', expect.stringContaining(outcome),
    ])
    expect(ctx.sparkyDesk.chatHistory(sparky.id, false).some(message => message.sparkyFolderJob !== undefined)).toBe(false)
    expect(ctx.projects.projectFolderJob('cafe-project')?.state).toBe(state)
    expect(ctx.projects.project('cafe-project')?.folder).toBe(state === 'ready' ? destination : undefined)
    expect(clone).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(0)
  } finally {
    finishClone()
    linkGrants.delete(ctx.root)
    clone.mockRestore()
    vi.unstubAllEnvs()
    await ctx.fiber.dispose()
  }
})

it('reports an interrupted folder setup in its original chat after restart', async () => {
  const ctx = await core()
  const chatId = sparkyOf(ctx.bots.list())!.id
  const projectId = 'cafe-project'
  const proposalId = 'folder-proposal'
  const jobId = 'folder-job'
  try {
    ctx.projects.adopt({ id: projectId, name: 'Coffee shop' })
    ctx.chats.postOnce(chatId, {
      id: 'result-' + proposalId, role: 'assistant', content: 'Checking the folder for Coffee shop.', at: Date.now(),
      sparkyProposalResult: { proposalId, outcomes: ['done'] }, sparkyFolderJob: { projectId, jobId },
    })
    const jobs = join(dataDir, 'project-folder-jobs')
    mkdirSync(jobs)
    writeFileSync(join(jobs, projectId + '.json'), JSON.stringify({
      job: { id: jobId, state: 'cloning', destination: join(dataDir, 'checkout') },
    }))
  } finally {
    await ctx.fiber.dispose()
  }

  const reopened = await core()
  try {
    expect(reopened.chats.history(chatId).at(-1)).toMatchObject({
      replyTo: proposalId, content: expect.stringContaining('Folder setup interrupted.'),
    })
    expect(reopened.projects.projectFolderJob(projectId)?.state).toBe('interrupted')
  } finally {
    await reopened.fiber.dispose()
  }
})

describe('Sparky recovery', () => {
  it('keeps a signed-out request through restart, then answers it once after sign-in', async () => {
    const ctx = await core()
    const { project } = stuck(ctx)
    const sparky = sparkyOf(ctx.bots.list())!
    const chatId = sparkyChatId(project.id)
    const request = 'Add a task to check the checkout page'
    let requestId: string
    try {
      ctx.effect(() => ctx.runtimes.add({ ...echo, id: signedOut.id, status: async () => signedOut }))
      ctx.bots.update(sparky.id, { runtime: signedOut.id })
      ctx.sparkyDesk.send(project.id, request)
      await until(() => waitingForSparky(ctx.chats.history(chatId)).size === 1)
      const history = ctx.chats.history(chatId)
      requestId = history[0]!.id!
      expect(history[0]).toMatchObject({ role: 'user', content: request })
      expect(waitingForSparky(history).get(requestId)).toMatchObject({
        role: 'assistant', content: expect.stringContaining('I received your message. I am signed out of Test Assistant on this computer.'),
        sparkyFailure: { kind: 'signed-out', action: 'settings' },
      })
      expect(requests).toHaveLength(0)
    } finally { await ctx.fiber.dispose() }

    const reopened = await core(false, dataDir, undefined, true)
    try {
      await reopened.plugin(Log, { dataDir })
      let runtime = signedOut
      reopened.runtimes.add({ ...echo, id: signedOut.id, status: async () => runtime })
      reopened.bots.update(sparky.id, { runtime: signedOut.id })
      await reopened.runtimes.refresh(signedOut.id)
      expect(waitingForSparky(reopened.chats.history(chatId)).has(requestId)).toBe(true)
      runtime = { ...signedOut, state: 'ready', actions: [], cli: { ...signedOut.cli!, signedIn: true } }
      await reopened.runtimes.refresh(signedOut.id)
      await until(() => waitingForSparky(reopened.chats.history(chatId)).size === 0)
      await reopened.runtimes.refresh()
      reopened.sparkyDesk.retry(chatId, requestId)
      expect(requests.map(each => each.messages.at(-1)?.content)).toEqual([request])
      expect(reopened.chats.history(chatId).filter(message => message.role === 'user')).toHaveLength(1)
      expect((await reopened.log.query({ eventPrefixes: ['sparky.turn_resumed'] })).entries).toEqual([
        expect.objectContaining({ event: 'sparky.turn_resumed', data: { requestId } }),
      ])
    } finally { await reopened.fiber.dispose() }
  })

  it('offers another ready model and uses it once without changing the Home model', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Log, { dataDir })
      const sparky = sparkyOf(ctx.bots.list())!
      ctx.runtimes.add({ ...echo, id: signedOut.id, status: async () => signedOut })
      await ctx.runtimes.refresh()
      ctx.bots.update(sparky.id, { runtime: signedOut.id })
      ctx.sparkyDesk.sendHome('What can you help with?')
      const history = () => ctx.chats.history(sparky.id)
      await until(() => waitingForSparky(history()).size === 1)
      const [requestId, failure] = [...waitingForSparky(history())][0]!
      expect(failure.sparkyFailure?.alternative).toEqual({ runtime: 'echo', label: 'm' })
      expect((await ctx.log.query({ eventPrefixes: ['sparky.turn_failed'] })).entries).toEqual([
        expect.objectContaining({ event: 'sparky.turn_failed', data: { reason: 'signed-out', requestId } }),
      ])
      ctx.sparkyDesk.retry(sparky.id, requestId)
      ctx.sparkyDesk.retry(sparky.id, requestId)
      await until(() => waitingForSparky(history()).size === 0)
      expect(ctx.bots.get(sparky.id)?.runtime).toBe(signedOut.id)
      expect(requests.map(each => each.bot.runtime)).toEqual(['echo'])
    } finally { await ctx.fiber.dispose() }
  })

  it('answers the waiting request when the person chooses a model', async () => {
    const ctx = await core()
    try {
      const sparky = sparkyOf(ctx.bots.list())!
      await ctx.runtimes.refresh()
      ctx.bots.update(sparky.id, { runtime: 'no-model' })
      ctx.sparkyDesk.sendHome('What can you help with?')
      const history = () => ctx.chats.history(sparky.id)
      await until(() => waitingForSparky(history()).size === 1)
      expect(history().at(-1)?.sparkyFailure?.kind).toBe('no-model')
      ctx.bots.update(sparky.id, { runtime: 'echo', model: 'm' })
      await until(() => waitingForSparky(history()).size === 0)
      expect(requests.map(each => each.messages.at(-1)?.content)).toEqual(['What can you help with?'])
    } finally { await ctx.fiber.dispose() }
  })

  it('resumes as soon as a resting provider comes back', async () => {
    const ctx = await core()
    try {
      const sparky = sparkyOf(ctx.bots.list())!
      let runtime: RuntimeStatus = {
        ...signedOut, state: 'busy', detail: 'The assistant is resting after reaching its limit.', cli: { ...signedOut.cli!, signedIn: true }, actions: [],
        cooling: [{ label: signedOut.label, reason: 'usage limit reached', until: Date.now() + 60_000 }],
      }
      ctx.runtimes.add({ ...echo, id: runtime.id, status: async () => runtime })
      ctx.bots.update(sparky.id, { runtime: runtime.id })
      await ctx.runtimes.refresh()
      ctx.sparkyDesk.sendHome('What needs me?')
      const history = () => ctx.chats.history(sparky.id)
      await until(() => waitingForSparky(history()).size === 1)
      expect(history().at(-1)?.sparkyFailure?.kind).toBe('resting')
      runtime = { ...runtime, state: 'ready', cooling: [] }
      await ctx.runtimes.refresh(runtime.id)
      await until(() => waitingForSparky(history()).size === 0)
      expect(requests).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('saves timeout findings and continues the original request with the draft', async () => {
    const ctx = await core()
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const sparky = sparkyOf(ctx.bots.list())!
      const { project } = stuck(ctx)
      const id = 'slow'
      let resumed: RuntimeChatRequest | undefined
      let begin!: () => void
      let release!: () => void
      const started = new Promise<void>(resolve => { begin = resolve })
      const delayed = new Promise<void>(resolve => { release = resolve })
      ctx.runtimes.add({
        ...echo, id, status: async () => ({ ...await echo.status(), id }),
        async *chat(request) {
          if (request.bot.instructions.includes('Continue the original request')) {
            resumed = request
            yield { type: 'text', delta: 'Checkout still needs a regression check.' }
            return
          }
          yield { type: 'text', delta: 'Checkout failed its review checks.\n\nPROPOSE: [{"kind":"create","name":"Check checkout"}]' }
          begin()
          await delayed
          yield { type: 'text', delta: 'This answer arrived too late' }
        },
      })
      ctx.bots.update(sparky.id, { runtime: id })
      await ctx.runtimes.refresh()
      const question = 'What happened with Checkout page?'
      ctx.sparkyDesk.send(project.id, question)
      await started
      await vi.advanceTimersByTimeAsync(120_000)
      const history = () => ctx.sparkyDesk.history(project.id)
      const timeout = history().at(-1)
      expect(timeout?.sparkyFailure?.kind).toBe('timeout')
      expect(timeout?.content).toContain('Checkout page (Review)')
      expect(timeout?.content).toContain('Checkout failed its review checks.')
      expect(timeout?.content).toContain('Create Check checkout')
      expect(timeout?.content).toContain('What’s left')
      expect(timeout?.card).toBeUndefined()
      release()
      await vi.advanceTimersByTimeAsync(0)
      expect(history().map(message => message.role)).toEqual(['user', 'assistant'])
      expect(waitingForSparky(history()).size).toBe(1)

      ctx.sparkyDesk.retry('sparky-' + project.id, timeout!.replyTo!)
      await vi.advanceTimersByTimeAsync(0)
      expect(resumed?.bot.instructions).toContain('Checkout failed its review checks.')
      expect(resumed?.bot.instructions).toContain('Check checkout')
      expect(resumed?.messages.at(-1)?.content).toBe(question)
      expect(history().map(message => message.role)).toEqual(['user', 'assistant', 'assistant'])
      expect(waitingForSparky(history()).size).toBe(0)
    } finally { await ctx.fiber.dispose() }
  })

  it('puts an explanation before built-in status for a request that was not handled', async () => {
    const ctx = await core()
    try {
      answer = 'PROJECT_STATUS'
      const { project } = stuck(ctx)
      ctx.sparkyDesk.send(project.id, 'Add a task to test checkout')
      await until(() => waitingForSparky(ctx.sparkyDesk.history(project.id)).size > 0)
      const reply = ctx.sparkyDesk.history(project.id).find(message => message.role === 'assistant')
      expect(reply?.content).toMatch(/^I received your message\. I could only show the project status\. I did not handle your request\./)
      expect(reply?.sparkyFailure?.kind).toBe('status-only')
      expect(reply?.content).toContain('Checkout page')
      expect(cards(ctx.sparkyDesk.history(project.id), 'status')).toHaveLength(0)
    } finally { await ctx.fiber.dispose() }
  })
})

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

function recordRun(ctx: Context, task: Task, source: string, output: string): void {
  const node = ctx.nodes.self()
  const record: ReviewRecord = {
    id: 'review-' + task.id, projectId: task.projectId, taskId: task.id, round: 3,
    agentId: 'reviewer', agentName: 'Reviewer', nodeId: node.id, nodeName: node.name,
    state: 'queued', note: '', createdAt: 1, source: 'test', prompt: '', diff: '',
  }
  ctx.projects.createReview(record)
  ctx.projects.recordReview(record, { state: 'sent back', note: source + ' reviewer found a regression.', finishedAt: 2 })
  ctx.projects.record(task.id, {
    result: source + ' builder handed in the changes.',
    proof: [
      { status: 'failed', label: 'Tests', note: output, at: 3 },
      { status: 'passed', label: 'Typecheck', note: 'Passing output should stay out.', at: 4 },
    ],
  })
}

function stoppedReviewFixture(ctx: Context, result?: string) {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Demo run' })
  ctx.projects.setReview(project.id, 'reviewer')
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Run the demo loop', ownerNode: ctx.nodes.self().id })
  ctx.projects.record(task.id, { status: 'Review', ...(result === undefined ? {} : { result }) })
  return { project, task }
}

function finishReview(ctx: Context, task: Task, verdict: Pick<ReviewRecord, 'state' | 'note' | 'decision'>) {
  const current = ctx.projects.task(task.id)!
  const id = 'stop-review-' + task.id
  const record: ReviewRecord = {
    id, projectId: task.projectId, taskId: task.id, round: (current.reviewRounds ?? 0) + 1,
    agentId: 'reviewer', agentName: 'Reviewer', nodeId: ctx.nodes.self().id, nodeName: ctx.nodes.self().name,
    state: 'queued', note: '', createdAt: Date.now(), source: reviewSource(current), prompt: '', diff: '',
  }
  ctx.projects.record(task.id, { reviewAttempt: id })
  ctx.projects.createReview(record)
  ctx.projects.recordReview(record, { ...verdict, finishedAt: Date.now() })
}

describe("a project's own chat with Sparky", () => {
  it('restores an answer for the person while keeping later model turns and the coordinator reply masked', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Knowledge, { dir: join(dataDir, 'Knowledge') })
      ctx.runtimes.add({
        ...echo, id: 'sanitized-sparky',
        status: async () => ({ ...await echo.status(), id: 'sanitized-sparky', local: false, routeClass: 'own-vendor' }),
      })
      ctx.bots.update(sparkyOf(ctx.bots.list())!.id, { runtime: 'sanitized-sparky' })
      const { project } = stuck(ctx)
      const scope = 'project:' + project.id
      const email = 'quasar-contact@example.test'
      const draft = { title: 'Quasar contact', body: 'The Quasar contact is ' + email }
      const visibleNote = ctx.knowledge.write(scope, draft)
      const privateNote = ctx.knowledge.write(scope, { title: 'Quasar confidential', body: 'Quasar private: private@example.test' })
      ctx.knowledge.setPrivacy({ kind: 'note', id: privateNote.id }, 'private')
      answer = 'The previous contact was ' + email + '.'
      ctx.sparkyDesk.send(project.id, 'Who was the Quasar contact?')
      await until(() => ctx.sparkyDesk.history(project.id).length === 2)
      expect(requests[0]?.bot.instructions).toContain(email)
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toBe(answer)

      ctx.projects.update(project.id, { sanitizeKnowledge: true })
      answer = 'The contact is [EMAIL_1].'
      ctx.sparkyDesk.send(project.id, 'Who is the Quasar contact?')
      await until(() => ctx.sparkyDesk.history(project.id).length === 4)
      expect(requests[1]?.bot.instructions).toContain('The Quasar contact is [EMAIL_1]')
      expect(requests[1]?.bot.instructions).not.toMatch(/quasar-contact@example\.test|private@example\.test/)
      expect(requests[1]?.messages.map(message => message.content).join('\n')).not.toContain(email)
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toBe('The contact is ' + email + '.\n\nPersonal values masked: 1')

      ctx.knowledge.remove(scope, visibleNote.id)
      answer = 'There is no contact note.'
      ctx.sparkyDesk.send(project.id, 'What else can you tell me?')
      await until(() => ctx.sparkyDesk.history(project.id).length === 6)
      expect(requests[2]?.messages.map(message => message.content).join('\n')).not.toMatch(/quasar-contact@example\.test|Personal values masked/)
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toBe(answer + '\n\nPersonal values masked: 0')

      ctx.knowledge.write(scope, draft)
      answer = 'The contact is [EMAIL_1].'
      const events = vi.fn()
      ctx.on('turn/event', events)
      const reply = await ctx.sparkyDesk.coordinatorChat(project.id, 'Who is the Quasar contact?', 3000, {
        for: { kind: 'coordinator', name: 'Knowledge helper' }, scope: 'coordinate',
      })
      expect(requests[3]?.bot.instructions).toContain('The Quasar contact is [EMAIL_1]')
      expect(reply).toMatchObject({ text: 'The contact is [EMAIL_1].' })
      expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn/status', text: 'Personal values masked: 1' }))

      ctx.projects.update(project.id, { sanitizeKnowledge: false })
      answer = 'Checked again.'
      ctx.sparkyDesk.send(project.id, 'Check the current Quasar contact.')
      await until(() => ctx.sparkyDesk.history(project.id).at(-1)?.content === answer)
      expect(requests[4]?.messages.map(message => message.content).join('\n')).not.toMatch(/Personal values masked|\[EMAIL_1\]/)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses the owning project setting for Home lessons and delegated consults', async () => {
    const ctx = await core(true)
    try {
      await ctx.plugin(Knowledge, { dir: join(dataDir, 'Knowledge') })
      ctx.runtimes.add({
        ...echo, id: 'trusted-echo',
        status: async () => ({ ...await echo.status(), id: 'trusted-echo', local: false, routeClass: 'own-vendor' }),
      })
      const sparky = sparkyOf(ctx.bots.list())!
      ctx.bots.update(sparky.id, { runtime: 'trusted-echo' })
      const projects = ['Console', 'Catalogue'].map(name => {
        const project = ctx.projects.create({ name, orgId: ctx.orgs.active() })
        ctx.knowledge.addLesson(project.id, { text: `Write to ${name.toLowerCase()}@example.test.`, evidence: [] })
        return project
      })
      const [enabled, off] = projects
      ctx.projects.update(enabled!.id, { sanitizeKnowledge: true })
      answer = ({ messages }) => messages.at(-1)?.content.includes('Your part:') ? 'Checked this part. Reference [EMAIL_1].' :
        'PROPOSE: ' + JSON.stringify(projects.map(project => ({
          project: project.id, kind: 'delegate', key: project.name.toLowerCase(), mode: 'existing', brief: 'Summarize ' + project.name,
        })))
      ctx.sparkyDesk.sendHome('Summarize Console and Catalogue.')
      await until(() => ctx.chats.history(sparky.id).at(-1)?.role === 'assistant')
      expect(requests[0]?.bot.instructions).toMatch(/Console: Write to \[EMAIL_\d{7}\]\./)
      expect(requests[0]?.bot.instructions).toContain('Catalogue: Write to catalogue@example.test.')
      expect(requests[0]?.bot.instructions).not.toContain('console@example.test')
      for (const [project, expected] of [[enabled!, '[EMAIL_1]'], [off!, 'catalogue@example.test']] as const) {
        const prompt = requests.map(request => request.messages.at(-1)?.content).find(text => text?.includes('Your part: Summarize ' + project.name))
        expect(prompt).toContain(`Write to ${expected}.`)
        expect(prompt).not.toContain('console@example.test')
      }
      expect(ctx.chats.history(sparky.id).at(-1)?.content).toContain('Reference [EMAIL_1].')
      expect(ctx.chats.history(sparky.id).at(-1)?.content).not.toContain('console@example.test')
      expect(ctx.projectChat.history(enabled!.id).map(message => message.content)).toContain('Personal values masked: 1')
      expect(ctx.projectChat.history(off!.id)).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses the fail-closed route for an opted-in project consult', async () => {
    const ctx = await core(true)
    try {
      await ctx.plugin(Knowledge, { dir: join(dataDir, 'Knowledge') })
      const runtime: BotRuntime = {
        ...echo, id: 'consult-fixture', chatOnly: true,
        status: async () => ({
          ...await echo.status(), id: 'consult-fixture', local: false, routeClass: 'own-vendor',
          providerRouteClasses: { vendor: 'own-vendor' },
        }),
      }
      ctx.runtimes.add(runtime)
      const sparky = sparkyOf(ctx.bots.list())!
      ctx.bots.update(sparky.id, { runtime: runtime.id, model: 'vendor/model' })
      const project = ctx.projects.create({ name: 'Consult fixture', orgId: ctx.orgs.active() })
      const scope = 'project:' + project.id
      const contact = 'consult-contact@example.test'
      const open = 'Quasar uses a rehearsal channel.'
      const note = ctx.knowledge.write(scope, { title: 'Quasar Contact', body: 'The Quasar contact is ' + contact })
      ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')
      ctx.knowledge.write(scope, { title: 'Quasar procedure', body: open })
      answer = 'Checked.'
      const consult = () => ctx.work.consult('Quasar details?', undefined, undefined, 'coordinator', (route, sanitizer) =>
        ctx.knowledge.relevant('Quasar details?', project.id, undefined, true, ctx.knowledge.privacyFilter(route), sanitizer), project.id)

      await consult()
      expect(requests[0]?.messages.at(-1)?.content).toContain(contact)
      ctx.bots.update(sparky.id, { model: 'retired/model' })
      await consult()
      const withoutMasking = requests[1]?.messages.at(-1)?.content
      expect(withoutMasking).toContain(open)
      expect(withoutMasking).not.toContain(contact)
      expect(ctx.projectChat.history(project.id)).toEqual([])
      ctx.projects.update(project.id, { sanitizeKnowledge: true })
      await consult()
      const unknown = requests[2]?.messages.at(-1)?.content
      expect(unknown).toContain(open)
      expect(unknown).not.toContain(contact)
      expect(unknown).not.toContain('[EMAIL_1]')
      expect(ctx.projectChat.history(project.id).map(message => message.content)).toEqual(['Personal values masked: 0'])

      runtime.route = async () => ({
        id: runtime.id, routeClass: 'own-vendor', model: 'vendor/model', label: 'Fixture',
        baseURL: 'http://127.0.0.1.invalid', apiKey: 'fixture', contextWindow: 32_000, maxTokens: 1000,
      })
      await consult()
      const explicit = requests[3]?.messages.at(-1)?.content
      expect(explicit).toContain('The Quasar contact is [EMAIL_1]')
      expect(explicit).not.toContain(contact)
      expect(ctx.projectChat.history(project.id).map(message => message.content)).toEqual(['Personal values masked: 0', 'Personal values masked: 1'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('filters project and home knowledge using the selected model route', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Knowledge, { dir: join(dataDir, 'Knowledge') })
      ctx.runtimes.add({
        ...echo,
        id: 'test-routes',
        status: async () => ({
          ...await echo.status(), id: 'test-routes', models: ['on-device', 'online'], defaultModel: 'on-device',
          modelRouteClasses: { 'on-device': 'local', online: 'free' },
        }),
      })
      const sparky = sparkyOf(ctx.bots.list())!
      const { project } = stuck(ctx)
      const scope = `project:${project.id}`
      const rule = ctx.knowledge.write(scope, { title: 'Review migrations', body: 'Give migrations their own review.', category: 'Rules' })
      const lesson = ctx.knowledge.addLesson(project.id, { text: 'Split checkout changes by file.', evidence: [] })
      const note = ctx.knowledge.write(scope, { title: 'Migration detail', body: 'The migration uses a staging table.' })
      ctx.knowledge.write(scope, { title: 'Migration schedule', body: 'The migration starts Friday.' })
      for (const { id } of [rule, lesson, note]) ctx.knowledge.setPrivacy({ kind: 'note', id }, 'private')
      answer = 'The migration uses a staging table.'
      ctx.bots.update(sparky.id, { runtime: 'test-routes', model: 'on-device' })
      ctx.sparkyDesk.send(project.id, 'How is the migration planned?')
      await until(() => ctx.sparkyDesk.history(project.id).length === 2)
      for (const line of [rule.title, lesson.title, note.title]) expect(requests[0]?.bot.instructions).toContain(line)

      answer = 'I found the schedule.'
      ctx.bots.update(sparky.id, { model: 'online' })
      ctx.sparkyDesk.send(project.id, 'When does the migration start?')
      await until(() => ctx.sparkyDesk.history(project.id).length === 4)
      expect(requests[1]?.bot.instructions).toContain('The migration starts Friday.')
      for (const line of [rule.title, lesson.title, note.title]) expect(requests[1]?.bot.instructions).not.toContain(line)
      expect(requests[1]?.messages.map(message => message.content).join('\n')).not.toContain('staging table')

      ctx.sparkyDesk.sendHome('What have we learned?')
      await until(() => ctx.chats.history(sparky.id).length === 2)
      expect(requests[2]?.bot.instructions).not.toContain(lesson.title)

      ctx.bots.update(sparky.id, { model: 'on-device' })
      await ctx.sparkyDesk.coordinatorChat(project.id, 'What do we know about the migration?', 3000, {
        for: { kind: 'coordinator', name: 'Knowledge helper' }, scope: 'coordinate',
      })
      expect(requests[3]?.bot.instructions).toContain('The migration starts Friday.')
      expect(requests[3]?.bot.instructions).not.toContain(note.title)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([true, false])('includes project learning blocks only when populated (%s)', async populated => {
    const ctx = await core()
    try {
      await ctx.plugin(Knowledge, { dir: join(dataDir, 'Knowledge') })
      const { project } = stuck(ctx)
      if (populated) {
        ctx.knowledge.write(`project:${project.id}`, {
          category: 'Rules', title: 'Review migrations', body: 'Give migrations their own review.',
        })
        ctx.knowledge.addLesson(project.id, { text: 'Split checkout changes by file.', evidence: ['TASK-1'] })
      }
      ctx.sparkyDesk.send(project.id, 'What should we do next?')
      await until(() => ctx.sparkyDesk.history(project.id).length === 2)
      const brief = requests[0]!.bot.instructions
      const blocks = [
        'Project rules\n### Rules · Review migrations\nGive migrations their own review.',
        'Lessons from this project\n\nSplit checkout changes by file.',
        'Apply them when you write, size, order and assign tasks.',
      ]
      for (const block of populated ? blocks : ['Project rules', 'Lessons from this project', blocks[2]!]) {
        expect(brief.includes(block)).toBe(populated)
      }
    } finally { await ctx.fiber.dispose() }
  })

  it('includes at most three newest lessons per project on Home within a shared 600-character budget', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Knowledge, { dir: join(dataDir, 'Knowledge') })
      const { project } = stuck(ctx)
      const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Bookshop' })
      for (const text of ['Check menus.', 'Check prices.', 'Check receipts.', 'Check payments.']) {
        ctx.knowledge.addLesson(project.id, { text, evidence: [] })
      }
      const long = ['stock', 'orders', 'returns'].map(area => `Review ${area} ${'carefully '.repeat(20).trim()}.`)
      for (const text of long) ctx.knowledge.addLesson(other.id, { text, evidence: [] })

      ctx.sparkyDesk.sendHome('What should we do next?')
      const sparky = sparkyOf(ctx.bots.list())!
      await until(() => ctx.chats.history(sparky.id).at(-1)?.role === 'assistant')
      const brief = requests[0]!.bot.instructions
      expect(brief).toContain("You are Sparky Admin: you see every project of this person and you coordinate with the Sparky PM of each project, who knows that project's rules, lessons and board.\nOn Home you can propose task changes")
      const block = brief.match(/Lessons from these projects\n(?:[^\n]+\n?)+/)?.[0].trimEnd()
      expect(block?.length).toBeLessThanOrEqual(600)
      expect(block).toContain(`${project.name}: Check payments.`)
      expect(block).toContain(`${project.name}: Check receipts.`)
      expect(block).toContain(`${project.name}: Check prices.`)
      expect(block).toContain(`${other.name}: ${long[2]}`)
      expect(block).toContain(`${other.name}: ${long[1]}`)
      expect(brief).not.toContain('Check menus.')
      expect(brief).not.toContain(long[0])
      expect(block!.indexOf('Check payments.')).toBeLessThan(block!.indexOf('Check receipts.'))
    } finally { await ctx.fiber.dispose() }
  })

  it('explains a TASK-284-style review stop and creates a diff-check task only after Do it', async () => {
    const ctx = await core(true)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { project, task } = stoppedReviewFixture(ctx, 'Bash was denied for the 20-run loop.')
      ctx.projects.setReviewRoundLimit(project.id, 3)
      ctx.projects.setSelfRepair(project.id, false)
      ctx.projects.record(task.id, { reviewRounds: 2, sendBackNotes: ['Earlier send-back: confirm which tasks cover the demo fixes.'] })
      finishReview(ctx, task, { state: 'sent back', note: 'Check the other tasks’ diffs first.' })
      watchMilestones(ctx, dataDir)
      await ctx.work.reviewTasks()
      await vi.advanceTimersByTimeAsync(0)
      expect(cards(ctx.sparkyDesk.history(project.id), 'proposal')).toHaveLength(1)
      const [report] = ctx.sparkyDesk.history(project.id)
      expect(report?.content).toContain(task.code)
      expect(report?.content).toContain('reached the reviewer round limit')
      expect(report?.content).toContain('Bash was denied for the 20-run loop')
      expect(report?.content).toContain('Check the other tasks’ diffs first.')
      expect(report?.content).toContain('Earlier send-back')
      expect(report?.card).toMatchObject({ kind: 'proposal', available: true, buttonOnly: true,
        rows: [{ label: 'Create Check the related diffs for ' + task.code }] })
      const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
      const decide = api['projects.sparky.decideProposal']!
      await expect(decide(project.id, report!.id, true, 'voice')).rejects.toThrow('Choose Do it')
      await ctx.work.reviewTasks()
      await vi.advanceTimersByTimeAsync(250)
      expect(ctx.sparkyDesk.history(project.id)).toEqual([report])
      expect(ctx.projects.board(project.id)).toHaveLength(1)
      await decide(project.id, report!.id, true, 'button')
      expect(ctx.projects.board(project.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'Check the related diffs for ' + task.code, status: 'Backlog' }),
      ]))
      expect(ctx.projects.task(task.id)?.reviewNotice).toContain('Stopped after 3 reviewer rounds')
      await expect(decide(project.id, report!.id, true, 'button')).rejects.toThrow('no longer available')
    } finally { await ctx.fiber.dispose() }
  })

  it('explains a reviewer decision and an exhausted review retry once each', async () => {
    const ctx = await core(true)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      watchMilestones(ctx, dataDir)
      const { project, task } = stoppedReviewFixture(ctx)
      finishReview(ctx, task, { state: 'asked the person', decision: 'direction', note: 'Should the report use calendar days or workdays?' })
      await ctx.work.reviewTasks()
      const retrying = ctx.projects.createTask({ projectId: project.id, name: 'Crew schedule', ownerNode: ctx.nodes.self().id })
      const review = ctx.projects.record(retrying.id, { status: 'Review', result: 'Added the crew schedule.' })
      ctx.projects.record(retrying.id, {
        reviewRetry: { version: ctx.nodes.self().version ?? 'unknown', attempts: 3, reviewer: ctx.nodes.self().id + ':reviewer', source: retrySource(review) },
      })
      finishReview(ctx, retrying, { state: 'failed', note: 'The reviewer could not read the diff from its computer.' })
      await ctx.work.reviewTasks()
      await vi.advanceTimersByTimeAsync(1)
      expect(cards(ctx.sparkyDesk.history(project.id), 'proposal')).toHaveLength(2)
      const stopReports = () => ctx.sparkyDesk.history(project.id).filter(message => message.id?.startsWith('task-stop-'))
      const reports = stopReports()
      const decision = reports.find(message => message.content.startsWith(task.code + ' '))
      const retry = reports.find(message => message.content.startsWith(retrying.code + ' '))
      expect(decision?.content).toContain('Should the report use calendar days or workdays?')
      expect(decision?.content).toContain('builder’s last result is missing')
      expect(decision?.card).toMatchObject({ available: true, rows: [{ label: expect.stringContaining('Prepare decision options') }] })
      expect(retry?.content).toContain('stopped retrying')
      expect(retry?.content).toContain('The reviewer could not read the diff from its computer.')
      expect(retry?.card).toMatchObject({ available: true, rows: [{ label: expect.stringContaining('Investigate what stopped') }] })
      const stopped = ctx.projects.task(retrying.id)!
      const { failed, ...retryState } = stopped.reviewRetry!
      expect(failed).toBe(true)
      expect(taskStop({ ...stopped, reviewRetry: retryState }, retryState.version)?.kind).toBe('retries')
      expect(taskStop({ ...stopped, reviewRetry: { ...retryState, failed: false } }, retryState.version)).toBeUndefined()
      const history = ctx.sparkyDesk.history(project.id)
      ctx.emit('task/milestone', {
        type: 'task/milestone', milestone: 'needs-you', projectId: project.id, taskId: retrying.id,
        at: Date.now(), reason: 'Ready for your review',
      })
      await ctx.work.reviewTasks()
      await vi.advanceTimersByTimeAsync(275)
      expect(ctx.sparkyDesk.history(project.id)).toEqual(history)
      expect(ctx.projects.board(project.id)).toHaveLength(2)
      const changed = ctx.projects.record(retrying.id, { feedback: 'The same stop now has new evidence.' })
      expect(taskStop(changed, retryState.version)?.key).toBe(taskStop(stopped, retryState.version)?.key)
      expect(stopReports().find(message => message.id === retry?.id)?.card).toMatchObject({ available: false })
      const invoke = vi.fn()
      await expect(ctx.sparkyDesk.decideProposal(project.id, retry!.id!, true, 'button', AT_THE_WINDOW.for, invoke)).rejects.toThrow('no longer available')
      expect(invoke).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  }, 10_000)

  it('waits for a linked task’s evidence when its stop arrives before its board update', async () => {
    const ctx = await core()
    const peerDir = join(dataDir, 'linked-stop')
    mkdirSync(peerDir)
    const peer = await core(false, peerDir)
    try {
      const project = peer.projects.create({ orgId: peer.orgs.active(), name: 'Linked demo' })
      const node = peer.nodes.self()
      const task = peer.projects.createTask({ projectId: project.id, name: 'Run the demo loop', ownerNode: node.id })
      ctx.projects.adopt(project)
      const scope = 'project:' + project.id
      const sync = () => ctx.oplog.apply(scope, peer.oplog.since(scope, ctx.oplog.vector(scope)))
      sync()
      const stopped = peer.projects.record(task.id, { dispatchState: 'failed', failures: 2, error: 'The builder’s connection closed twice.' })
      const event: CoreEvent = {
        type: 'task/milestone', milestone: 'needs-you', projectId: project.id, taskId: task.id, at: stopped.updatedAt,
        stopKey: taskStop(stopped, node.version ?? 'unknown')!.key,
      }
      ctx.emit('nodes/event', node.id, event)
      expect(ctx.sparkyDesk.history(project.id)).toEqual([])
      sync()
      await until(() => cards(ctx.sparkyDesk.history(project.id), 'proposal').length === 1)
      expect(ctx.sparkyDesk.history(project.id)[0]?.content).toContain('The builder’s connection closed twice.')
      ctx.emit('nodes/event', node.id, event)
      expect(ctx.sparkyDesk.history(project.id)).toHaveLength(1)
      expect(ctx.projects.board(project.id)).toHaveLength(1)
    } finally {
      await peer.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('uses the shared workload charts when Sparky selects the dashboard and completes the live turn', async () => {
    const ctx = await core(true)
    try {
      await ctx.plugin(LiveTurns)
      const { project } = stuck(ctx)
      const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Another project' })
      ctx.projects.createTask({ projectId: other.id, name: 'Outside this dashboard' })
      const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
      const question = '¿Tienen mucho encima las máquinas y sus agentes?'
      const summary = 'Aquí tienes la carga actual de los equipos y sus agentes.'
      answer = summary + '\nWORKLOAD:'
      const { turnId } = api['projects.sparky.send']!(project.id, question) as { turnId: string }
      await until(() => ctx.sparkyDesk.history(project.id).length === 2)
      const charts = await api['projects.sparky.workload']!(project.id)
      expect(requests[0]?.bot.instructions).toContain('WORKLOAD: on its own final line')
      expect(ctx.sparkyDesk.history(project.id)).toMatchObject([
        { role: 'user', content: question },
        { id: turnId, role: 'assistant', content: summary, card: { kind: 'workload', charts } },
      ])
      expect(charts).toEqual(expect.arrayContaining([
        expect.objectContaining({ title: 'Open tasks by computer', kind: 'pie', slices: [{ label: ctx.nodes.self().name, value: 1, percent: 100 }] }),
        expect.objectContaining({ title: 'Agent status across computers', kind: 'pie' }),
      ]))
      expect(ctx.live.list()).toEqual([])

      answer = 'The checkout task is waiting on checks.'
      api['projects.sparky.send']!(project.id, 'Why is the checkout task blocked?')
      await until(() => ctx.sparkyDesk.history(project.id).length === 4)
      expect(cards(ctx.sparkyDesk.history(project.id), 'status')).toHaveLength(0)
      expect(ctx.sparkyDesk.history(project.id).at(-1)).toMatchObject({ role: 'assistant', content: answer })
    } finally { await ctx.fiber.dispose() }
  })

  it('includes recorded review notes, failed check output and the last builder result of a named local task', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Cart totals', ownerNode: ctx.nodes.self().id })
      recordRun(ctx, task, 'Local', 'Assertion failed. ' + 'x'.repeat(900) + 'Beyond the excerpt.')
      ctx.sparkyDesk.send(project.id, 'Why did ' + task.name + ' stop?')
      await until(() => requests.length > 0)
      const brief = requests[0]!.bot.instructions
      expect(brief).toContain('Local reviewer found a regression.')
      expect(brief).toContain('Failed check output: Tests: Assertion failed.')
      expect(brief).toContain('[output shortened]')
      expect(brief).toContain('Builder’s last result: Local builder handed in the changes.')
      expect(brief).not.toContain('Beyond the excerpt.')
      expect(brief).not.toContain('Passing output should stay out.')
    } finally { await ctx.fiber.dispose() }
  })

  it('reads a finished task from its linked owner and reports when that computer goes offline', async () => {
    const ctx = await core()
    const remote = await core(false, join(dataDir, 'peer'))
    try {
      const owner = remote.nodes.self()
      const project = remote.projects.create({ orgId: remote.orgs.active(), name: 'Peer project' })
      const task = remote.projects.createTask({ projectId: project.id, name: 'A finished task', status: 'Done', ownerNode: owner.id })
      remote.projects.record(task.id, { result: 'Stale board result.' })
      const scope = 'project:' + project.id
      ctx.projects.adopt(project)
      ctx.oplog.apply(scope, remote.oplog.since(scope, {}))
      recordRun(remote, task, 'Remote', 'Remote test assertion.')
      expect(ctx.projects.task(task.id)?.result).toBe('Stale board result.')

      const peer = { id: owner.id, name: 'Build Studio', url: 'http://peer', linkedAt: 0, queued: [] }
      const list = vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...peer, state: 'online' }])
      const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_node, method, args, asking) => {
        const api = createApi(remote, { local: false, peer: ctx.nodes.self().id, asking,
          pickFolder: async () => undefined, openExternal: async () => undefined })
        return await api.handlers[method]!(...args)
      })
      ctx.sparkyDesk.send(project.id, 'What happened to ' + task.code + '?')
      await until(() => requests.length > 0)
      const brief = requests[0]!.bot.instructions
      expect(call).toHaveBeenCalledWith(owner.id, 'tasks.runEvidence', [project.id, task.id], expect.anything())
      expect(brief).toContain('Remote reviewer found a regression.')
      expect(brief).toContain('Failed check output: Tests: Remote test assertion.')
      expect(brief).toContain('Builder’s last result: Remote builder handed in the changes.')
      expect(brief).not.toContain('Stale board result.')

      list.mockReturnValue([{ ...peer, state: 'offline' }])
      call.mockClear()
      ctx.sparkyDesk.send(project.id, 'Read ' + task.code + ' again.')
      await until(() => requests.length > 1)
      const offline = requests[1]!.bot.instructions
      expect(offline).toContain('Build Studio is offline')
      expect(offline).not.toContain('Stale board result.')
      expect(offline).not.toContain('Remote test assertion.')
      expect(call).not.toHaveBeenCalled()
    } finally {
      await remote.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it.each(['project', 'Home'])('reads all 60 open tasks before named task text in %s chat', async chat => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      // Leave headroom for the complete board while the oversized goal forces trimming.
      contextWindow = 12_000
      ctx.projects.update(project.id, { goal: 'Optional goal detail. '.repeat(1_200) })
      const agent = sparkyOf(ctx.bots.list())!.id
      const computer = ctx.nodes.self().id
      const prompt = 'Keep the existing chart filters. ' + 'Show totals. '.repeat(25)
      const acceptance = 'Totals match source data. ' + 'Retain exports. '.repeat(20)
      const named = ctx.projects.createTask({
        projectId: project.id, name: 'Reporting', status: 'Done', prompt, acceptance, parents: [task.id], agentId: agent, ownerNode: computer,
      })
      const open = ctx.projects.createTask({ projectId: project.id, name: 'Dashboard', prompt, acceptance, parents: [named.id] })
      const other = ctx.projects.create({ orgId: project.orgId, name: 'Other' })
      const outside = ctx.projects.createTask({ projectId: other.id, name: 'Reporting', prompt: 'Foreign project prompt' })
      // Supply a large board without timing the shared store's task creation.
      const active = Array.from({ length: 58 }, (_, index): Task => {
        const status = index % 3 === 0 ? 'In progress' : 'Review'
        const dispatchState = index % 3 === 0 ? 'working' : index % 3 === 1 ? undefined : 'awaiting_merge'
        return {
          ...open, id: 'board-task-' + index, code: 'BOARD-' + index, name: 'Board task ' + index + ' detail'.repeat(60),
          status, dispatchState, agentId: agent + '-' + index, ownerNode: index % 2 === 0 ? computer : 'omarchy',
          outsideWaits: [{ projectId: other.id, taskId: outside.id, label: outside.name, status: outside.status }],
        }
      })
      ctx.projects.createTask({ projectId: project.id, name: 'Archived', status: 'Done' })
      const board = ctx.projects.board.bind(ctx.projects)
      vi.spyOn(ctx.projects, 'board').mockImplementation(id => id === project.id ? [...board(id), ...active] : board(id))
      const request = 'Add pie charts to ' + named.code!.toLowerCase() + ' in ' + project.name + '.'
      if (chat === 'Home') ctx.sparkyDesk.sendHome(request)
      else ctx.sparkyDesk.send(project.id, request)
      await until(() => requests.length > 0)
      const instructions = requests[0]!.bot.instructions
      expect(instructions).toContain('Tasks named in the request:')
      expect(instructions).toContain(JSON.stringify({
        task: named.code, name: named.name, status: 'Done', agent, computer, prompt: prompt.trim(), acceptance: acceptance.trim(),
        waits: [task.code],
      }))
      const compact = instructions.split('Open tasks for ' + project.name)[1]!.split('\n\n')[0]!
      const rows = compact.split('\n').slice(1).map(line => JSON.parse(line))
      expect(rows).toHaveLength(60)
      expect(rows).toContainEqual(expect.objectContaining({ task: task.code, status: 'Review' }))
      expect(rows).toContainEqual({ task: open.code, status: 'Backlog', agent: null, computer: null, waits: [named.code] })
      for (const row of active) expect(rows).toContainEqual({
        task: row.code, status: row.status, agent: row.agentId, computer: row.ownerNode, waits: [named.code],
        outsideWaits: [other.id + '/' + outside.code], ...(row.dispatchState && { dispatch: row.dispatchState }),
      })
      expect(instructions.indexOf(prompt.trim())).toBeGreaterThan(instructions.indexOf(compact))
      expect(instructions.length).toBeLessThan(2 * contextWindow)
      expect(instructions).not.toContain('Additional tasks omitted')
      expect(instructions).not.toContain('Foreign project prompt')
      expect(instructions).not.toContain('Archived')
    } finally { await ctx.fiber.dispose() }
  }, 20_000)

  it.each(['project', 'home'] as const)('answers open pull request requests from task records in %s chat on Codex', async chat => {
    const ctx = await core()
    try {
      const sparky = sparkyOf(ctx.bots.list())!
      ctx.bots.update(sparky.id, { runtime: 'codex' })
      const { project, task } = stuck(ctx)
      const pr = 'https://github.com/example/coffee/pull/42'
      ctx.projects.record(task.id, {
        pr, dispatchState: 'awaiting_merge',
        proof: [
          { status: 'failed', label: 'Tests', at: 1 },
          { status: 'passed', label: 'Pull request', at: 2 },
        ],
      })
      const closed = ctx.projects.createTask({ projectId: project.id, name: 'Closed change' })
      ctx.projects.record(closed.id, { pr: 'https://github.com/example/coffee/pull/41', status: 'Done', reviewClosed: true })
      const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Tea shop', goal: 'Sell tea online.' })
      const foreign = ctx.projects.createTask({ projectId: other.id, name: 'Tea checkout' })
      ctx.projects.record(foreign.id, { pr: 'https://github.com/example/tea/pull/7' })

      const question = 'Can you review and merge the open pull requests for Coffee shop?'
      const chatId = chat === 'home' ? sparky.id : sparkyChatId(project.id)
      const { turnId } = chat === 'home' ? ctx.sparkyDesk.sendHome(question) : ctx.sparkyDesk.send(project.id, question)
      const [user, reply] = ctx.chats.history(chatId).slice(-2)
      expect(user).toMatchObject({ role: 'user', content: question })
      expect(reply).toMatchObject({ id: turnId, replyTo: user!.id, role: 'assistant' })
      expect(reply?.content).toContain('can’t verify which pull requests are open on GitHub, see live GitHub checks, or merge')
      expect(reply?.content).toContain(task.code + ' ' + task.name)
      expect(reply?.content).toContain(pr)
      expect(reply?.content).toContain('Recorded task checks — Tests failed.')
      expect(reply?.content).not.toMatch(/Pull request passed|\/pull\/41|\/pull\/7/)
      expect(reply?.card).toBeUndefined()

      ctx.projects.record(task.id, { status: 'Done' })
      const empty = chat === 'home' ? ctx.sparkyDesk.sendHome('Run gh pr list for Coffee shop') : ctx.sparkyDesk.send(project.id, 'Run gh pr list')
      expect(ctx.chats.history(chatId).at(-1)).toMatchObject({
        id: empty.turnId,
        content: expect.stringContaining('No pull requests recorded on unfinished tasks.'),
      })
      expect(requests).toHaveLength(0)
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    [MERGE_CARD_CONFLICT, true, 'Sparky brings the latest main next.'],
    [MERGE_CARD_CONFLICT, false, 'Resolve the conflicts and merge the pull request on GitHub.'],
    ['Checks fail without this change: Typecheck: missing types', true, 'Fix the failing checks on the default branch so the merge can retry.'],
    ['Needs a manual merge on GitHub: 1200 changed lines, over the 1000-line limit', true, 'Split the change or merge the pull request manually on GitHub.'],
  ])('gives Sparky the recorded merge block and next step for %s with self-repair %s', async (reason, selfRepair, next) => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      ctx.projects.setSelfRepair(project.id, selfRepair)
      ctx.projects.setReview(project.id, 'person')
      const self = ctx.nodes.self()
      ctx.projects.setMerger(project.id, { nodeId: self.id, agentId: sparkyOf(ctx.bots.list())!.id, name: self.name })
      const blocked = ctx.projects.createTask({ projectId: project.id, name: 'Blocked change' })
      const pr = 'https://github.com/a/b/pull/384'
      ctx.projects.record(blocked.id, { status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person', approvedHead: 'head', pr })
      ctx.projects.recordMerge(blocked, { id: 'blocked', pr, head: 'head', summary: '', state: 'blocked', reason })
      const approval = ctx.projects.createTask({ projectId: project.id, name: 'Reviewable change' })
      ctx.projects.record(approval.id, { status: 'Review', result: 'Finished.' })

      ctx.sparkyDesk.send(project.id, `What should happen to ${blocked.code} and ${approval.code}?`)
      await until(() => requests.length > 0)
      const instructions = requests[0]!.bot.instructions
      const rows = instructions.split('\n').filter(line => line.startsWith('{"task":')).map(line => JSON.parse(line))
        .filter(row => row.name !== undefined)
      expect(rows.filter(row => row.task === blocked.code)).toEqual([
        expect.objectContaining({ merge: 'blocked', mergeBlock: { reason, next } }),
        expect.objectContaining({ merge: 'blocked', mergeBlock: { reason, next } }),
      ])
      expect(rows.filter(row => row.task === approval.code)).toEqual([
        expect.objectContaining({ next: 'Waiting for your approval on the task card.' }),
        expect.objectContaining({ next: 'Waiting for your approval on the task card.' }),
      ])
      expect(instructions.split('\n').find(line => line.startsWith(`${blocked.code} ${blocked.name} ·`))).toContain(next)
      expect(instructions).not.toContain('Accept it on its card')
    } finally { await ctx.fiber.dispose() }
  })

  it('includes one line for the latest local main-thread warning in status', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Log, { dataDir })
      const { project } = stuck(ctx)
      ctx.log.write('warn', MAIN_THREAD_BUSY, { data: { op: 'task.read', callsPerMinute: 19_668, secondsPerMinute: 14.2 } })
      await ctx.sparkyDesk.status(project.id)
      const card = cards(ctx.sparkyDesk.history(project.id), 'status').at(-1)
      const line = 'This computer · task.read kept the main thread busy for five minutes (19668 calls/min, 14.2 seconds/min).'
      expect(card?.content.split('\n').filter(part => part.includes('main thread'))).toEqual([line])
      expect(card?.card).toMatchObject({ kind: 'status', status: { mainThreadWarning: line } })
    } finally { await ctx.fiber.dispose() }
  })

  it('shows where the project stands as a card, then Sparky answers with it in view, apart from the team chat', async () => {
    const ctx = await core()
    const { project, task } = stuck(ctx)
    const sparky = sparkyOf(ctx.bots.list())!
    const answering = () => ctx.chats.answeringIn(chatId => chatId === sparkyChatId(project.id))
    ctx.sparkyDesk.send(project.id, '¿Qué me necesita hoy?')
    expect(answering()).toBe(true)
    await until(() => ctx.sparkyDesk.history(project.id).length === 3 && !answering())
    const [asked, card, answer] = ctx.sparkyDesk.history(project.id)
    expect(asked).toMatchObject({ role: 'user', content: '¿Qué me necesita hoy?' })
    expect(card?.card?.kind).toBe('status')
    if (card?.card?.kind !== 'status') throw new Error('No status card.')
    expect(card.card.status.groups.map(group => [group.decision, group.items.map(item => item.taskId)])).toEqual([['checks', [task.id]]])
    expect(card.card.status.groups[0]?.items[0]?.name).toBe(task.name)
    expect(card.card.status.summary?.needsYou).toEqual([task.code ?? task.name])
    expect(answer).toMatchObject({ role: 'assistant', content: 'TASK-1 waits on its checks: press Send back with a note.' })

    // Sparky reads the snapshot in its brief, and answers in the person's language; the card itself is never sent.
    const instructions = requests[0]?.bot.instructions ?? ''
    expect(instructions.startsWith(sparky.instructions)).toBe(true)
    expect(instructions).toContain('You are Sparky PM of the project "Coffee shop": Sparky Admin sees every project and may hand this project a part of a larger request. You are one on one with the person about the project "Coffee shop"')
    expect(instructions).toContain("Answer in the language of the person's last message")
    expect(instructions).toContain(`Needs you: ${task.code}\n${task.code} Checkout page · Checks failed before the merge: npm test.`)
    expect(requests[0]?.messages.map(message => message.content)).toEqual(['¿Qué me necesita hoy?'])
    expect(requests[0]?.messages.some(message => message.card !== undefined)).toBe(false)

    // The team's chat and Sparky's own chat are untouched, and the project's threads do not list it.
    expect(ctx.projectChat.history(project.id)).toEqual([])
    expect(ctx.chats.history(sparky.id)).toEqual([])
    expect(ctx.chats.ids(`project-${project.id}`)).toEqual([])
    await ctx.fiber.dispose()
  })

  it('posts one card per status request, and the Status button bypasses the model', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
      const history = () => ctx.sparkyDesk.history(project.id)
      for (const [index, question] of ['How are we doing?', 'Could you give me a project status update?'].entries()) {
        api['projects.sparky.send']!(project.id, question)
        await until(() => history().length === (index + 1) * 3)
        expect(cards(history(), 'status')).toHaveLength(index + 1)
      }
      await api['projects.sparky.status']!(project.id)
      expect(cards(history(), 'status')).toHaveLength(3)
      expect(history().at(-1)?.content).toContain('Merged since the last status: 0')
      expect(requests).toHaveLength(2)

      ctx.projects.createTask({ projectId: project.id, name: 'Check shipping' })
      answer = 'The shipping task is on the board.'
      api['projects.sparky.send']!(project.id, 'Summarize the shipping task.')
      await until(() => history().at(-1)?.content === answer)
      expect(cards(history(), 'status')).toHaveLength(3)
    } finally { await ctx.fiber.dispose() }
  })

  describe('idle on a decision', () => {
    // Two computers as the router sees them: this one and a peer, each reading as a fresh look at every poll.
    async function idleFixture() {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
      const ctx = await core(true)
      vi.spyOn(ctx.work, 'builderStatus').mockReturnValue({ cores: 8, limit: 8, running: 0, queued: 0 })
      const { project, task } = stuck(ctx)
      const builder = ctx.bots.create({ name: 'Builder', runtime: 'echo', role: 'builder', model: '', instructions: '', orgId: ctx.orgs.active() })
      ctx.projects.setAutoRun(project.id, true)
      ctx.projects.setSelfRepair(project.id, false)
      const self = ctx.nodes.self()
      ctx.projects.setRouter(project.id, { nodeId: self.id, name: self.name, moves: true })
      ctx.projects.createTask({ projectId: project.id, name: 'Publish checkout', parents: [task.id] })
      const live = { remoteWorking: 0, look: 0, lookAt: undefined as number | undefined, unanswered: [] as string[] }
      const status = (nodeId: string, working: number): RouterStatus => ({
        version: ROUTING_VERSION, at: Date.now(), nodeId, name: nodeId, stopped: false, updating: false, updatePending: false,
        takes: true, limit: 8, working, queued: 0,
        builders: [{ id: builder.id, name: 'Builder', runtime: 'echo', role: 'builder', free: working === 0 }],
        projects: { [project.id]: { folder: true, held: false, builders: [builder.id] } },
      })
      ctx.provide('router', {
        overview: () => ({
          computer: { id: self.id, name: self.name },
          projects: [{ id: project.id, name: project.name, moves: true, whyNot: {}, reviewHold: { held: [], open: [] } }],
          lastLook: { at: live.lookAt ?? Date.now() + live.look, durationMs: 1, ready: 0, unanswered: live.unanswered },
          statuses: { [self.id]: status(self.id, 0), peer: status('peer', live.remoteWorking) },
          decisionsLastHour: 0,
        }),
        status: () => status(self.id, 0),
      } as never)
      const news = () => cards(ctx.sparkyDesk.history(project.id), 'news').flatMap(message => message.content.split('\n'))
        .filter(line => line.includes('is idle waiting for your decision'))
      const shared = () => ctx.projectChat.history(project.id).filter(message => message.content.includes('is idle waiting for your decision'))
      // Each poll is a new look at the computers.
      const observe = async (times = 1) => {
        for (let i = 0; i < times; i++) { live.look++; await vi.advanceTimersByTimeAsync(15_300) }
      }
      return { ctx, project, task, live, news, shared, observe }
    }

    it('says once per transition, with the card, the step and the dependents, and again after each rearm', async () => {
      const { ctx, project, task, live, news, shared, observe } = await idleFixture()
      try {
        await observe()
        expect(news()).toEqual([])
        await observe()
        expect(news()).toHaveLength(1)
        expect(news()[0]).toContain(`Coffee shop is idle waiting for your decision on ${task.code}: Checks failed.`)
        expect(news()[0]).toContain('Next: ')
        expect(news()[0]).toContain('1 task waits for it.')
        expect(shared()).toHaveLength(1)
        await observe(3)
        expect(news()).toHaveLength(1)
        expect(shared()).toHaveLength(1)

        // A build resumes on the other computer: nothing while it runs, then the same block is said again.
        live.remoteWorking = 1
        await observe(2)
        live.remoteWorking = 0
        await observe()
        expect(news()).toHaveLength(1)
        await observe()
        expect(news()).toHaveLength(2)

        // A different blocker rearms too.
        const other = ctx.projects.createTask({ projectId: project.id, name: 'Menu' })
        ctx.projects.record(other.id, { status: 'Review', result: 'Built it.', reviewNotice: 'Waiting for you: checks: npm test' })
        ctx.projects.createTask({ projectId: project.id, name: 'Print menu', parents: [other.id] })
        ctx.projects.createTask({ projectId: project.id, name: 'Post menu', parents: [other.id] })
        await observe()
        expect(news()).toHaveLength(2)
        await observe()
        expect(news()).toHaveLength(3)
        expect(news()[2]).toContain(`${other.code}`)
        expect(news()[2]).toContain('2 tasks wait for it.')

        ctx.projects.setAutoRun(project.id, false)
        await observe(3)
        expect(news()).toHaveLength(3)
      } finally {
        vi.useRealTimers()
        await ctx.fiber.dispose()
      }
    })

    it('counts a look only once and stays quiet on a computer that is not the router', async () => {
      const { ctx, project, live, news, shared, observe } = await idleFixture()
      try {
        // The same look read three times is one observation.
        live.lookAt = Date.now()
        await observe(3)
        expect(news()).toEqual([])
        live.lookAt = undefined
        await observe(2)
        expect(news()).toHaveLength(1)

        // Another computer is the router: this one never says it, however long it looks.
        const other = ctx.projects.createTask({ projectId: project.id, name: 'Menu' })
        ctx.projects.record(other.id, { status: 'Review', result: 'Built it.', reviewNotice: 'Waiting for you: checks: npm test' })
        ctx.projects.setRouter(project.id, { nodeId: 'someone-else', name: 'Other', moves: true })
        await observe(4)
        expect(news()).toHaveLength(1)
        expect(shared()).toHaveLength(1)
      } finally {
        vi.useRealTimers()
        await ctx.fiber.dispose()
      }
    })

    it('does not say it while a build runs on another computer', async () => {
      const { ctx, live, news, shared, observe } = await idleFixture()
      try {
        live.remoteWorking = 1
        await observe(5)
        expect(news()).toEqual([])
        expect(shared()).toEqual([])
        live.remoteWorking = 0
        await observe(2)
        expect(news()).toHaveLength(1)
      } finally {
        vi.useRealTimers()
        await ctx.fiber.dispose()
      }
    })

    it('drops a waiting line when the project recovers before it is posted, and says it later if idle again', async () => {
      const { ctx, live, news, shared, observe } = await idleFixture()
      try {
        await observe()
        // The second look queues the line; work resumes before the queue posts it.
        live.look++
        await vi.advanceTimersByTimeAsync(14_705)
        live.remoteWorking = 1
        await vi.advanceTimersByTimeAsync(300)
        expect(news()).toEqual([])
        expect(shared()).toEqual([])
        live.remoteWorking = 0
        await observe()
        expect(news()).toEqual([])
        await observe()
        expect(news()).toHaveLength(1)
        expect(shared()).toHaveLength(1)
      } finally {
        vi.useRealTimers()
        await ctx.fiber.dispose()
      }
    })

    it('does not say it when autoRun is switched off before the line posts', async () => {
      const { ctx, project, live, news, shared, observe } = await idleFixture()
      try {
        await observe()
        live.look++
        await vi.advanceTimersByTimeAsync(14_705)
        ctx.projects.setAutoRun(project.id, false)
        await vi.advanceTimersByTimeAsync(300)
        expect(news()).toEqual([])
        expect(shared()).toEqual([])
      } finally {
        vi.useRealTimers()
        await ctx.fiber.dispose()
      }
    })

    it('does not count a look where an allowed computer did not answer', async () => {
      const { ctx, live, news, shared, observe } = await idleFixture()
      try {
        live.unanswered = ['peer']
        await observe(4)
        expect(news()).toEqual([])
        expect(shared()).toEqual([])
        live.unanswered = []
        await observe()
        expect(news()).toEqual([])
        await observe()
        expect(news()).toHaveLength(1)
      } finally {
        vi.useRealTimers()
        await ctx.fiber.dispose()
      }
    })

    it('keeps the first notice when a dependent is added to the announced decision', async () => {
      const { ctx, project, task, news, shared, observe } = await idleFixture()
      try {
        await observe(2)
        expect(news()).toHaveLength(1)
        expect(news()[0]).toContain('1 task waits for it.')
        // Only the count changes: same card, same decision, same step.
        ctx.projects.createTask({ projectId: project.id, name: 'Announce', parents: [task.id] })
        await observe(4)
        expect(news()).toHaveLength(1)
        expect(shared()).toHaveLength(1)
        expect(news()[0]).toContain('1 task waits for it.')
      } finally {
        vi.useRealTimers()
        await ctx.fiber.dispose()
      }
    })

    it('ignores an excluded computer that does not answer, but still counts an allowed one working', async () => {
      const { ctx, project, live, news, observe } = await idleFixture()
      try {
        ctx.projects.update(project.id, { excludedBuildNodes: ['peer'] })
        live.unanswered = ['peer']
        await observe(2)
        expect(news()).toHaveLength(1)

        // Allowed again, and working: nothing is said for a new episode.
        ctx.projects.update(project.id, { excludedBuildNodes: [] })
        live.remoteWorking = 1
        const other = ctx.projects.createTask({ projectId: project.id, name: 'Menu' })
        ctx.projects.record(other.id, { status: 'Review', result: 'Built it.', reviewNotice: 'Waiting for you: checks: npm test' })
        ctx.projects.createTask({ projectId: project.id, name: 'Print menu', parents: [other.id] })
        ctx.projects.createTask({ projectId: project.id, name: 'Post menu', parents: [other.id] })
        live.unanswered = []
        await observe(4)
        expect(news()).toHaveLength(1)
      } finally {
        vi.useRealTimers()
        await ctx.fiber.dispose()
      }
    })

    it('ignores an unanswered routing exclusion but still counts project work already assigned there', async () => {
      const { ctx, project, task, live, shared, observe } = await idleFixture()
      try {
        const router = ctx.projects.project(project.id)!.router!
        ctx.projects.setRouter(project.id, { ...router, settings: { excluded: ['peer'] } })
        vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ id: 'peer', name: 'Peer', url: '', state: 'online', linkedAt: 0, queued: [] }])
        live.unanswered = ['peer']
        await observe(2)
        expect(shared()).toHaveLength(1)

        ctx.projects.createTask({ projectId: project.id, name: 'Finish checkout', ownerNode: 'peer', status: 'In progress' })
        ctx.projects.record(task.id, { reviewNotice: 'Waiting for you: diff too large for every reviewer' })
        await observe(2)
        expect(shared()).toHaveLength(1)
      } finally {
        vi.useRealTimers()
        await ctx.fiber.dispose()
      }
    })

    it('needs two looks for a new decision on the same card', async () => {
      const { ctx, task, news, observe } = await idleFixture()
      try {
        await observe(2)
        expect(news()).toHaveLength(1)
        // The card goes back to work and returns to Review: a new decision, one look in.
        ctx.projects.record(task.id, { status: 'In progress', result: 'Fixing it.' })
        await vi.advanceTimersByTimeAsync(1_000)
        ctx.projects.record(task.id, { status: 'Review', result: 'Built it again.', reviewNotice: 'Waiting for you: checks: npm test' })
        await observe()
        expect(news()).toHaveLength(1)
        await observe()
        expect(news()).toHaveLength(2)
      } finally {
        vi.useRealTimers()
        await ctx.fiber.dispose()
      }
    })
  })

  it('includes the idle reason and groups in the status card and answer', async () => {
    const ctx = await core(true)
    try {
      vi.spyOn(ctx.work, 'builderStatus').mockReturnValue({ cores: 8, limit: 8, running: 3, queued: 0 })
      const { project, task } = stuck(ctx)
      ctx.projects.setSelfRepair(project.id, false)
      const child = ctx.projects.createTask({ projectId: project.id, name: 'Publish checkout', parents: [task.id] })
      await ctx.sparkyDesk.status(project.id)
      const idleReason = `${task.code} waits for you and holds up 1 task. Nothing is ready to build.`
      expect(cards(ctx.sparkyDesk.history(project.id), 'status').at(-1)).toMatchObject({
        content: expect.stringContaining(`${idleReason} 1 waits for ${task.code}, 1 waits for you.`),
        card: { status: {
          idleReason,
          waitingGroups: [
            { kind: 'parent', count: 1, taskIds: [child.id], parents: [task.code] },
            { kind: 'person', count: 1, taskIds: [task.id] },
          ],
        } },
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports the local build lag and pending wait in status until the update is current', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      ctx.nodes.version = {
        version: '1.4.80', latestBuild: 82, updatingTo: 'abcdef0',
        updatePendingSince: Date.now() - 12 * 60_000, updateWaitReason: 'settling',
      }
      const line = 'This computer is 2 builds behind · Update waiting 12 min · Waiting for merges to settle'
      await ctx.sparkyDesk.status(project.id)
      const behind = cards(ctx.sparkyDesk.history(project.id), 'status').at(-1)
      expect(behind?.content.split('\n')).toContain(line)
      expect(behind?.card).toMatchObject({ status: { localUpdate: line } })

      ctx.nodes.version.version = '1.4.82'
      await ctx.sparkyDesk.status(project.id)
      const current = cards(ctx.sparkyDesk.history(project.id), 'status').at(-1)
      expect(current?.content).not.toContain('Update waiting')
      expect(current?.card).not.toHaveProperty('status.localUpdate')

      ctx.nodes.version = { version: '1.4.80', latestBuild: 82 }
      await ctx.sparkyDesk.status(project.id)
      expect(cards(ctx.sparkyDesk.history(project.id), 'status').at(-1)?.content).not.toContain('builds behind')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('adds the pending update to builder, merge and computer replies', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      ctx.nodes.version = {
        version: '1.4.81', updatingTo: 'abcdef0',
        updatePendingSince: Date.now() - 12 * 60_000, updateWaitReason: 'merge check',
      }
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([
        { id: 'studio', name: 'Mac Studio', url: 'http://studio', state: 'offline', linkedAt: 0, queued: [], latestBuild: 82 },
      ])
      const line = 'This computer is 1 build behind · Update waiting 12 min · Waiting for a running merge check'
      const replies = new Map<string, ChatMessage>()
      ctx.on('turn/event', event => {
        if (event.type === 'turn/done') replies.set(event.turnId, event.message)
      })
      for (const question of ['Which builders are free?', 'What merged today?', 'Is the Mac Studio online?', 'What is the project goal?']) {
        const { turnId } = ctx.sparkyDesk.send(project.id, question)
        await until(() => replies.has(turnId))
        const updateLines = replies.get(turnId)!.content.split('\n').filter(text => text.includes('Update waiting'))
        expect(updateLines).toEqual(question === 'What is the project goal?' ? [] : [line])
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps the thread across a restart, and counts what the person has not read', async () => {
    const ctx = await core()
    const { project, task } = stuck(ctx)
    ctx.sparkyDesk.send(project.id, 'Status please')
    await until(() => ctx.sparkyDesk.history(project.id).length === 3)
    const before = ctx.sparkyDesk.history(project.id)
    expect(before.at(-1)?.content).toBe(cards(before, 'status')[0]?.content)
    expect(before.at(-1)?.content.split('\n').slice(0, 2)).toEqual([
      'Done 0 (0 in the last 24 hours) · Review 1 · In progress 0 · Backlog 0',
      `Needs you: ${task.code}`,
    ])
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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const at = Date.now()
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: task.id, code: task.code, name: task.name, milestone: 'needs-you', at })
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: second.id, code: second.code, name: second.name, milestone: 'merged', at })
    // The same news twice is said once; the person's own approval already has its line.
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: second.id, code: second.code, name: second.name, milestone: 'merged', at })
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: second.id, code: second.code, name: second.name, milestone: 'approved', at, by: 'person:window' })
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: other.id, taskId: bread.id, code: bread.code, name: bread.name, milestone: 'review-cancelled', at })
    // Something a turn starting does not count as news.
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: task.id, code: task.code, name: task.name, milestone: 'started', at })

    await vi.advanceTimersByTimeAsync(10)
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')).toHaveLength(1)
    expect(cards(ctx.sparkyDesk.history(other.id), 'news')).toHaveLength(1)
    const news = cards(ctx.sparkyDesk.history(project.id), 'news')[0]!
    if (news.card?.kind !== 'news') throw new Error('No news card.')
    expect(news.card.items.map(item => [item.what, item.taskId])).toEqual([['needs-you', task.id], ['merged', second.id]])
    expect(news.content).toBe(`${task.code} Checkout page: Checks failed before the merge: npm test. Sparky sends it back to its builder.\n${second.code} Price list: Merged.`)
    expect(news.source).toBe('Sparky')
    expect(cards(ctx.sparkyDesk.history(other.id), 'news')[0]?.content).toBe(`${bread.code} Bread menu: Its review was cancelled.`)
    expect(ctx.sparkyDesk.unread()).toEqual({ [project.id]: 1, [other.id]: 1 })

    // Within the minute, the next news waits for it to pass, then comes as one message.
    ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: task.id, code: task.code, name: task.name, milestone: 'approved', at: at + 1, by: 'reviewer' })
    await vi.advanceTimersByTimeAsync(249)
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')).toHaveLength(2)
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')[1]?.content).toBe(`${task.code} Checkout page: Approved by its reviewer.`)
    await ctx.fiber.dispose()
  })

  it.each([
    { scenario: 'posts once with the notice text', hour: 18, running: true },
    { scenario: 'skips an empty board', hour: 18, running: false },
    { scenario: 'skips a running board when Off', hour: null, running: true },
  ])('the daily summary $scenario', async ({ hour, running }) => {
    const ctx = await core(true)
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 10, 21, 17, 59))
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop' })
      const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Another project' })
      if (running) {
        const task = ctx.projects.createTask({ projectId: project.id, name: 'Checkout page' })
        ctx.projects.record(task.id, { status: 'In progress' })
      }
      const notices: string[] = []
      ctx.on('task/milestone', event => {
        if (event.milestone === 'digest' && event.digest !== undefined) notices.push(event.digest.text)
      })
      setDailyHour(dataDir, hour)
      watchDigest(ctx, dataDir)
      await vi.advanceTimersByTimeAsync(120_250)
      const history = ctx.sparkyDesk.history(project.id)
      if (hour !== null && running) {
        expect(notices).toEqual([expect.stringContaining('0 merged, 1 running, 0 need you')])
        expect(history).toEqual([expect.objectContaining({
          role: 'assistant', source: 'Sparky', content: notices[0], card: { kind: 'news', items: [
            { what: 'sparky', name: 'Sparky', line: notices[0] },
          ] },
        })])
      } else {
        expect(notices).toEqual([])
        expect(history).toEqual([])
      }
      expect(ctx.sparkyDesk.history(other.id)).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('reports a merge stall in its project chat, reminds hourly, and reports its end once', async () => {
    const ctx = await core()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const start = Date.UTC(2026, 10, 21, 2, 7)
    vi.setSystemTime(start)
    try {
      const { project, task } = stuck(ctx)
      const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Another project' })
      const waiting: Task = {
        ...task, status: 'Review', approvedHead: 'head', dispatchState: 'awaiting_merge',
        mergeApproval: { at: start }, reviewNotice: 'Waiting for the project merge turn for 0s (held by TASK-343 for 5m 1s).',
      }
      const watch = new MergeStallWatch()
      const active = activeMergeStalls(ctx)
      const lines = () => cards(ctx.sparkyDesk.history(project.id), 'news').map(message => message.content)
      watch.observe([waiting, { ...waiting, id: 'second' }], start)
      const check = async (minutes: number) => {
        vi.setSystemTime(start + minutes * 60_000)
        const alert = watch.current(Date.now())
        if (alert === undefined) active.delete(project.id)
        else active.set(project.id, alert)
        await vi.advanceTimersByTimeAsync(250)
      }
      const stalled = '2 approved tasks have been waiting for the merge turn since 2026-11-21 02:07 UTC. No merge recorded. TASK-343 holds the merge turn.'
      await check(30)
      expect(lines()).toEqual([])
      await check(31)
      expect(lines()).toEqual([stalled])
      expect(cards(ctx.sparkyDesk.history(other.id), 'news')).toEqual([])
      await check(90)
      expect(lines()).toEqual([stalled])
      await check(91)
      expect(lines()).toEqual([stalled, stalled])
      watch.observe([], Date.now())
      await check(92)
      await check(93)
      expect(lines()).toEqual([stalled, stalled, 'The project merge turn is no longer stalled.'])
    } finally { await ctx.fiber.dispose() }
  })

  it('announces an all-Done board again only after a new task is added and the board is Done again', async () => {
    const ctx = await core()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(new Date(2026, 10, 20, 12))
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop' })
    const checkout = ctx.projects.createTask({ projectId: project.id, name: 'Checkout page' })
    const prices = ctx.projects.createTask({ projectId: project.id, name: 'Price list' })
    const menu = ctx.projects.createTask({ projectId: project.id, name: 'Menu' })
    const completions = () => cards(ctx.sparkyDesk.history(project.id), 'news')
      .flatMap(message => message.content.split('\n').filter(line => line.startsWith('Everything in ')))
    try {
      ctx.projects.record(checkout.id, { status: 'Done', reviewNotice: 'Merged by PerkOS Runtime.' })
      vi.setSystemTime(new Date(2026, 10, 21, 12))
      ctx.projects.record(prices.id, { status: 'Done', reviewNotice: 'Merged by PerkOS Runtime.' })
      await vi.advanceTimersByTimeAsync(10)
      expect(completions()).toEqual([])

      ctx.projects.record(menu.id, { status: 'Done' })
      await vi.advanceTimersByTimeAsync(5_010)
      const first = 'Everything in Coffee shop is done: 3 tasks, 1 merged today.'
      expect(completions()).toEqual([first])

      ctx.projects.record(menu.id, { status: 'Review' })
      ctx.projects.record(menu.id, { status: 'Done' })
      ctx.emit('task/milestone', {
        type: 'task/milestone', projectId: project.id, taskId: prices.id, name: prices.name,
        milestone: 'merged', at: Date.now(),
      })
      await vi.advanceTimersByTimeAsync(250)
      expect(cards(ctx.sparkyDesk.history(project.id), 'news')).toHaveLength(2)
      expect(completions()).toEqual([first])

      const labels = ctx.projects.createTask({ projectId: project.id, name: 'Labels' })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(completions()).toEqual([first])
      ctx.projects.record(labels.id, { status: 'Done', reviewNotice: 'Merged by PerkOS Runtime.' })
      await vi.advanceTimersByTimeAsync(5_250)
      expect(completions()).toEqual([first, 'Everything in Coffee shop is done: 4 tasks, 2 merged today.'])
    } finally {
      await ctx.fiber.dispose()
    }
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
    // Project chat breaks ties by report ID when the merges land in the same millisecond.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      ctx.projects.record(task.id, { status: 'Done', result: 'Built it.', pr: 'https://github.com/o/r/pull/12', reviewNotice: 'Merged by PerkOS Runtime.' })
      ctx.projects.record(other.id, { status: 'Done', result: 'Listed them.', pr: 'https://github.com/o/r/pull/13', reviewNotice: 'Merged by PerkOS Runtime.' })
    } finally { vi.useRealTimers() }

    await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 1)
    const reports = ctx.projectChat.history(project.id)
    expect(reports).toHaveLength(2)
    expect(reports[0]?.at).toBe(reports[1]?.at)
    expect(reports.map(message => message.content)).toEqual(expect.arrayContaining([
      expect.stringContaining(`${task.code} merged: `),
      expect.stringContaining(`${other.code} merged: `),
    ]))
    const news = cards(ctx.sparkyDesk.history(project.id), 'news')[0]!
    if (news.card?.kind !== 'news') throw new Error('No news card.')
    expect(news.card.items.filter(item => item.what === 'merged').map(item => item.taskId).sort()).toEqual([task.id, other.id].sort())
    expect(news.content.split('\n')).toHaveLength(3)
    expect(news.content.split('\n')).toEqual(expect.arrayContaining([
      `${task.code} Checkout page: Merged (PR #12).`,
      `${other.code} Price list: Merged (PR #13).`,
      'Everything in Coffee shop is done: 2 tasks, 2 merged today.',
    ]))
    // The reports do not come as a message of their own later either.
    await wait(400)
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('says each question about a computer once, under Computer health as its card does', async () => {
    const ctx = await core(true)
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop' })
    ctx.coordinator.notify(project.id, 'Studio has not answered for 60 minutes. Tasks: TASK-250.')
    ctx.coordinator.notify(project.id, 'Mini is almost out of disk space')
    const messages = ctx.coordinator.messages(project.id)
    const detector = new Milestones(join(dataDir, 'milestones.json'), messages[0]!.from, event => ctx.emit('task/milestone', event))
    detector.questions(project.id, messages, ctx.projects.board(project.id))

    await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 1)
    const news = cards(ctx.sparkyDesk.history(project.id), 'news')[0]!
    if (news.card?.kind !== 'news') throw new Error('No news card.')
    expect(news.card.items.map(item => [item.what, item.taskId, item.name])).toEqual([['needs-you', undefined, 'Computer health'], ['needs-you', undefined, 'Computer health']])
    expect(news.content.split('\n').sort()).toEqual(['Computer health: I could not check whether Studio is answering', 'Computer health: Mini is almost out of disk space'])
    await ctx.fiber.dispose()
  })

  it('checks queued task and computer notices again before posting news or briefing the model', async () => {
    const ctx = await core(true)
    try {
      const { project, task } = stuck(ctx)
      const local = ctx.nodes.self()
      const now = Date.now()
      const linked = (name: string, lastSeenAt: number, state: 'offline' | 'online' = 'offline') =>
        ({ id: name.replaceAll(' ', '-'), name, state, lastSeenAt, url: 'http://peer', linkedAt: lastSeenAt, queued: [] })
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([
        linked('Mac Studio', now - 60_000),
        linked('Online Mini', now - 3_600_000, 'online'),
        linked('Recovered Mini', now - 1_200_000),
        linked('Build Mini', now - 3_600_000),
      ])
      vi.spyOn(ctx.nodes, 'call').mockResolvedValue([])
      ctx.coordinator.ask(ctx.projects.task(task.id)!, 'Checkout is blocked by an old check')
      const currentTask = ctx.projects.createTask({ projectId: project.id, name: 'Price list' })
      ctx.coordinator.ask(currentTask, 'Price list is blocked until you choose a currency')
      for (const name of ['Mac Studio', 'Online Mini', 'Recovered Mini', 'Build Mini', 'Unknown Mini']) {
        ctx.coordinator.notify(project.id, `${name} has not answered for 60 minutes.`)
      }
      const messages = ctx.coordinator.messages.bind(ctx.coordinator)
      vi.spyOn(ctx.coordinator, 'messages').mockImplementation(id => messages(id).map(message => ({
        ...message, ts: message.text.startsWith('Recovered Mini') ? now - 3_600_000
          : message.taskId === task.id ? now - 1 : message.ts,
      })))
      const detector = new Milestones(join(dataDir, 'milestones.json'), local.id, event => ctx.emit('task/milestone', event))
      const board = ctx.projects.board(project.id)
      detector.questions(project.id, ctx.coordinator.messages(project.id), board.map(each => ({ ...each, ownerNode: local.id })))
      ctx.emit('task/milestone', { type: 'task/milestone', projectId: project.id, taskId: task.id, code: task.code, name: task.name, milestone: 'needs-you', at: now - 2 })
      // The block clears before the batch is posted, even though the task stays in Review.
      ctx.projects.record(task.id, { reviewNotice: null, dispatchState: 'working' })

      await until(() => cards(ctx.sparkyDesk.history(project.id), 'news').length === 1)
      ctx.sparkyDesk.send(project.id, 'What is still blocked?', false)
      await until(() => requests.length === 1)
      for (const report of [cards(ctx.sparkyDesk.history(project.id), 'news')[0]!.content, requests[0]!.bot.instructions]) {
        expect(report).not.toContain('old check')
        expect(report).toContain('you choose a currency')
        expect(report).not.toContain('Checkout page: Needs you')
        expect(report).not.toContain('Mac Studio has not answered')
        expect(report).not.toContain('Online Mini has not answered')
        expect(report).not.toContain('Recovered Mini has not answered')
        expect(report).not.toContain('Unknown Mini has not answered')
        expect(report).toContain('I could not check whether Unknown Mini is answering')
        expect(report).toContain('Build Mini has not answered')
      }
    } finally { await ctx.fiber.dispose() }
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
    await ctx.plugin(Repair, { everyMs: 0 })
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { project, task } = stuck(ctx)
    // The person presses Review again on Sparky's question: their own line says it, so it is not news.
    const question = ctx.coordinator.ask(ctx.projects.task(task.id, project.id)!, 'Review it again?', { kind: 'review-again', label: 'Review again' })
    ctx.coordinator.act(project.id, question, { kind: 'person' })
    expect(ctx.coordinator.messages(project.id).find(message => message.id === question)).toMatchObject({ ok: true, answer: 'Sparky is reviewing Checkout page again.' })
    expect(ctx.projects.task(task.id, project.id)?.repair?.note).toBe(ASKED_AGAIN)
    await vi.advanceTimersByTimeAsync(60)
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')).toEqual([])
    expect(ctx.sparkyDesk.unread()).toEqual({})

    // A split and another agent are Sparky's own; asking the person comes as their question instead.
    const split = `Sparky split Checkout page: it goes on as "Cart" with the work already done, and the rest moved to TASK-2. Smaller is easier to review.`
    const base = { from: 'node', fromName: 'Studio', to: 'person' as const, taskId: task.id, ok: true, ts: Date.now() }
    try {
      ctx.oplog.writeBatch('project:' + project.id, [
        { ...base, ts: base.ts + 1, id: 'split', kind: 'question', text: split, answer: split },
        { ...base, id: 'gave', kind: 'escalation', to: 'lead', text: 'Checkout page stopped after failing: no reason given', answer: 'Sparky gave Checkout page to Builder on Studio.' },
        { ...base, id: 'asked', kind: 'escalation', to: 'lead', text: 'Checkout page stopped after failing: no reason given', answer: 'Sparky asked you about it.' },
      ].map(({ id, ...fields }) => ({ entity: 'coordination', id, fields })))
      await vi.advanceTimersByTimeAsync(5_300)
    } finally { vi.useRealTimers() }
    expect(cards(ctx.sparkyDesk.history(project.id), 'news')).toHaveLength(1)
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
    await ctx.plugin(Repair, { everyMs: 0 })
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
    const question = ctx.coordinator.ask(ctx.projects.task(task.id, project.id)!, 'Review it again?', { kind: 'review-again', label: 'Review again' })
    ctx.coordinator.act(project.id, question, { kind: 'person' })
    expect(ctx.projects.task(task.id, project.id)?.repair?.note).toBe(ASKED_AGAIN)
    ctx.projects.record(second.id, { repair: { version: '1', count: 0, done: [], times: [], note: ASKED_AGAIN }, reviewNotice: null })
    expect(said(project.id, 'review-again', [task.id, second.id])).toMatchObject({ content: `You asked for another review of ${task.code} Checkout page and ${second.code} Cart.`, card: { taskIds: [task.id, second.id] } })

    ctx.projects.updateTask(waiting.id, { parents: [] })
    expect(said(project.id, 'drop-wait', [waiting.id])).toMatchObject({ content: `${waiting.code} Price list no longer waits.`, card: { taskIds: [waiting.id] } })
    ctx.projects.record(waiting.id, { status: 'In progress', dispatchState: 'queued' })
    expect(said(project.id, 'start', [waiting.id])).toMatchObject({ content: `You started ${waiting.code} Price list.`, card: { taskIds: [waiting.id] } })
    await ctx.fiber.dispose()
  })
})


describe('Sparky proposals', () => {
  it.each([
    ['x'.repeat(121), 'The task name is too long (121 characters).', 'at most 120 characters'],
    ['Check\u0000 checkout', 'The task name contains an unsupported character (U+0000).', 'without hidden or control characters'],
  ])('explains the rule for a refused name (%j)', (name, reason, rule) => {
    const json = JSON.stringify([{ kind: 'create', name }])
    expect(() => parseProposal(json)).toThrow(reason)
    expect(() => parseProposal(json)).toThrow(rule)
  })

  it('includes the task name rule in both proposal briefs', () => {
    expect(proposalBrief).toContain(taskNameRule)
    expect(homeProposalBrief).toContain(taskNameRule)
  })

  it.each([['project', proposalBrief], ['Home', homeProposalBrief]])('includes the task scope rules in the %s proposal brief', (_name, brief) => {
    expect(brief).toContain(`${taskNameRule}\n${taskScopeRules}\n`)
    expect(brief).toContain('Keep each task to one small change: propose one task for each problem in the request and one task for each part of a problem when its parts change different files.')
    expect(brief).toContain('In each prompt, give the evidence you observed, name the files and functions the task changes in backticks when you know them, and say what test proves the change.')
    expect(brief).toContain('End each prompt with: "Change only the files named here and their tests. One exception: when the typecheck fails in another file only because of a type or name this task changed, make the smallest edit there that makes it pass (at most 10 lines in each such file and three such files) and list those files in the result. If the task needs anything more than that, stop and say what is missing in the result."')
    expect(brief).toContain('The app adds waits for shared files.')
    expect(brief).toContain('Numbered lists, block order and sequence alone do not qualify.')
  })

  it.each([
    ['empty', '  ', 'The prompt is empty.'],
    ['too long', 'x'.repeat(8001), 'The prompt is too long. Use at most 8000 characters.'],
    ['not text', 42, 'The prompt must be text.'],
  ])('explains why a prompt was refused when it is %s', (_description, prompt, reason) => {
    const json = JSON.stringify([{ kind: 'create', name: 'Check checkout', prompt }])
    expect(() => parseProposal(json)).toThrow(reason)
  })

  it.each([false, true])('retries an invalid task name once and shows the corrected card (Home: %s)', async home => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const sparky = sparkyOf(ctx.bots.list())!
      const chatId = home ? sparky.id : sparkyChatId(project.id)
      const name = 'Check checkout ' + 'x'.repeat(120)
      const action = { kind: 'create', name, prompt: 'Verify card payments.', ...(home ? { project: project.id } : {}) }
      answer = () => requests.length === 1 ? 'PROPOSE: ' + JSON.stringify([action]) : JSON.stringify('Check checkout')
      const send = home ? ctx.sparkyDesk.sendHome('Add a checkout task.') : ctx.sparkyDesk.send(project.id, 'Add a checkout task.')
      await until(() => ctx.chats.history(chatId).at(-1)?.id === send.turnId)
      const history = ctx.chats.history(chatId)
      expect(history.map(message => message.role)).toEqual(['user', 'assistant'])
      expect(history.at(-1)?.content).toContain('The task name is too long')
      expect(history.at(-1)?.card).toMatchObject({ kind: 'proposal', available: true, rows: [
        { label: expect.stringContaining('Create Check checkout'), details: expect.arrayContaining([expect.stringContaining('Verify card payments.')]) },
      ] })
      expect(requests).toHaveLength(2)
      expect(requests[1]?.workspace).toBeUndefined()
      expect(ctx.projects.board(project.id)).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('shows both refusal reasons and leaves no card when the retry fails', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const chatId = sparkyChatId(project.id)
      answer = () => requests.length === 1
        ? 'PROPOSE: ' + JSON.stringify([{ kind: 'create', name: 'Check\ncheckout' }])
        : JSON.stringify('x'.repeat(121))
      const { turnId } = ctx.sparkyDesk.send(project.id, 'Add a checkout task.')
      await until(() => ctx.chats.history(chatId).at(-1)?.id === turnId)
      const reply = ctx.chats.history(chatId).at(-1)
      expect(reply?.content).toContain('First attempt. Action 1. The task name contains an unsupported character (U+000A).')
      expect(reply?.content).toContain('Second attempt. Action 1. The task name is too long (121 characters).')
      expect(reply?.card).toBeUndefined()
      expect(requests).toHaveLength(2)
      expect(ctx.projects.board(project.id)).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })
  const host = { pickFolder: async () => undefined, openExternal: async () => undefined }

  it.each(['current failure', 'older handoff'])('diagnoses a linked owner’s %s and retries it once after confirmation', async kind => {
    const tlsError = 'Post "https://api.github.com/graphql": tls: failed to verify certificate: x509: OSStatus -26276'
    const find = vi.fn().mockRejectedValue(new Error(tlsError))
    const open = vi.fn()
    const access = vi.spyOn(git, 'githubPullRequestAccess').mockResolvedValue({
      signIn: 'I could not verify GitHub CLI sign-in.', certificate: 'The CLI failed to verify GitHub’s certificate.',
    })
    const ctx = await core()
    const remote = await core(true, join(dataDir, 'owner'), { find, open, view: vi.fn() })
    try {
      const owner = { ...remote.nodes.self(), name: 'Build Mac mini' }
      vi.spyOn(remote.nodes, 'self').mockReturnValue(owner)
      const project = remote.projects.create({ orgId: remote.orgs.active(), name: 'Peer project' })
      const task = remote.projects.createTask({ projectId: project.id, name: 'A task in Review', status: 'Review', ownerNode: owner.id })
      remote.projects.record(task.id, { worktree: dataDir, pushRepo: 'example/repo', branch: 'feature', reviewNotice: 'Stale local notice' })
      const scope = 'project:' + project.id
      ctx.projects.adopt(project)
      ctx.oplog.apply(scope, remote.oplog.since(scope, {}))
      if (kind === 'current failure') {
        await expect(remote.work.approve(task.id)).rejects.toThrow(tlsError)
      } else {
        remote.projects.record(task.id, { reviewNotice: 'Waiting for you: ' + tlsError })
      }
      find.mockClear()
      expect(ctx.projects.task(task.id)?.reviewNotice).toBe('Stale local notice')

      vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, url: 'http://peer', linkedAt: 0, queued: [], state: 'online' }])
      const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_node, method, args, asking) =>
        createApi(remote, { ...host, local: false, peer: ctx.nodes.self().id, asking }).handlers[method]!(...args))
      const approve = vi.spyOn(remote.work, 'approve')
      const merge = vi.spyOn(remote.work, 'mergeDecision')
      const api = createApi(ctx, { ...host, local: true }).handlers
      const ask = async () => {
        // The model cannot add an approval or merge even if its output asks for one.
        answer = 'PROPOSE: [{"kind":"approve","task":"' + task.code + '"},{"kind":"merge","task":"' + task.code + '"}]'
        const { turnId } = api['projects.sparky.send']!(project.id, 'Can you retry the pull request for ' + task.code + '?') as { turnId: string }
        await until(() => ctx.sparkyDesk.history(project.id).some(message => message.id === turnId))
        return ctx.sparkyDesk.history(project.id).find(message => message.id === turnId)!
      }
      let proposal: ChatMessage
      if (kind === 'current failure') {
        ctx.emit('nodes/event', owner.id, {
          type: 'task/milestone', milestone: 'needs-you', projectId: project.id, taskId: task.id, at: Date.now(),
          reason: remote.projects.task(task.id)!.reviewNotice!.replace('Waiting for you: ', ''),
        })
        await until(() => cards(ctx.sparkyDesk.history(project.id), 'proposal').length === 1)
        proposal = cards(ctx.sparkyDesk.history(project.id), 'proposal')[0]!
      } else {
        proposal = await ask()
      }
      expect(call).toHaveBeenCalledWith(owner.id, 'tasks.pullRequestDiagnosis', [project.id, task.id], expect.anything())
      expect(access).toHaveBeenCalledTimes(1)
      expect(proposal.content).toContain('GitHub’s certificate could not be verified.')
      expect(proposal.content).toContain('On Build Mac mini, I could not verify GitHub CLI sign-in. The CLI failed to verify GitHub’s certificate.')
      expect(proposal.card).toMatchObject({ kind: 'proposal', rows: [{ label: 'Retry opening the pull request on Build Mac mini' }] })
      expect(find).not.toHaveBeenCalled()
      expect(() => api['tasks.retryPullRequest']!(task.id, 'token')).toThrow(NOT_AT_THE_WINDOW)

      const confirm = () => api['projects.sparky.decideProposal']!(project.id, proposal.id, true, 'button')
      const pending = confirm()
      await expect(confirm()).rejects.toThrow('no longer available')
      await pending
      expect(find).toHaveBeenCalledTimes(1)
      expect(call.mock.calls.filter(([, method]) => method === 'tasks.retryPullRequest')).toHaveLength(1)
      expect(open).not.toHaveBeenCalled()
      expect(approve).not.toHaveBeenCalled()
      expect(merge).not.toHaveBeenCalled()
      const result = ctx.sparkyDesk.history(project.id).at(-1)?.content
      expect(result).toContain('On Build Mac mini, open Terminal and run `gh auth status --hostname github.com`')
      expect(result).toContain('If Terminal shows the same certificate error, ask your administrator to fix certificate verification for api.github.com on that Mac.')
      expect((await ask()).card).toBeUndefined()
      expect(find).toHaveBeenCalledTimes(1)
      expect(remote.projects.task(task.id)?.status).toBe('Review')
    } finally {
      access.mockRestore()
      await remote.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })
  const offer = async (ctx: Context, projectId: string, actions: unknown[], intro = 'Here is what I suggest.', request = 'Please make these changes.') => {
    answer = intro + '\nPROPOSE: ' + JSON.stringify(actions)
    const api = createApi(ctx, { ...host, local: true }).handlers
    const { turnId } = api['projects.sparky.send']!(projectId, request) as { turnId: string }
    await until(() => ctx.sparkyDesk.history(projectId).some(message => message.id === turnId))
    expect(ctx.sparkyDesk.history(projectId).find(message => message.id === turnId)).toMatchObject({ card: { kind: 'proposal' } })
    return { id: turnId, decide: async (accept: boolean, via = 'button') => api['projects.sparky.decideProposal']!(projectId, turnId, accept, via) }
  }

  it.each([
    ['Create a task for the menu.', undefined],
    ['Create a task for the menu. Do not pin it to Routing builder 2.', undefined],
    ['Create a task for the menu and assign it to Routing builder 2.', 'agent'],
    ['Create a task for the menu on Build Mac.', 'computer'],
    ['Create a task for the menu. Keep it there.', 'agent'],
  ] as const)('keeps the person’s assignment intent for "%s"', async (request, fixed) => {
    const ctx = await core(true)
    try {
      ctx.nodes.rename('Build Mac')
      const ownerNode = ctx.nodes.self().id
      const project = projectWithCheckout(ctx, dataDir, { name: 'Coffee shop', orgId: ctx.orgs.active() })
      const draft = { name: 'Routing builder', role: 'builder', runtime: 'echo', model: '', instructions: '' }
      const builder = ctx.bots.create({ ...draft, name: 'Routing builder 2' })
      if (fixed === 'agent') ctx.bots.create(draft)
      if (fixed !== undefined) {
        ctx.projects.createTask({ projectId: project.id, name: 'Other task', status: 'In progress', agentId: builder.id })
      }
      const assignment = fixed === 'computer' ? {} : { agent: builder.id }
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu', ...assignment }], 'Here is the task.', request)
      await proposal.decide(true)
      const created = ctx.projects.board(project.id).find(task => task.name === 'Menu')
      expect(created).toMatchObject({ ownerNode, status: 'Backlog' })
      expect(created?.agentId).toBe(fixed === 'computer' ? undefined : builder.id)
      expect(created?.pin).toEqual(fixed === undefined ? undefined
        : fixed === 'computer' ? { nodeId: ownerNode } : { nodeId: ownerNode, agentId: builder.id })
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['New Project', 'Development desk'])('routes and starts the first Sparky PM task after creating through %s', async entry => {
    const ctx = await core(true)
    try {
      await ctx.plugin(Brakes)
      await ctx.plugin(router, { dataDir })
      await ctx.plugin(Scheduler)
      await ctx.plugin(Desks)
      const handlers = createApi(ctx, { ...host, local: true }).handlers
      const api = buildApi(async <T>(method: string, ...args: unknown[]) => await handlers[method]!(...args) as T, () => () => {})
      const orgId = ctx.orgs.active()
      const builder = { name: 'Builder', runtime: 'echo' }
      const draft = { ...builder, role: 'builder', model: '', instructions: '', orgId }
      ctx.bots.create({ ...draft, name: 'Full access only', runtime: 'grok' })
      const earlier = await api.projects.create({ orgId, name: 'Earlier project' })
      expect(earlier.router).toBeUndefined()
      expect(earlier.autoRun).toBeUndefined()

      const values = { name: 'Coffee shop', goal: 'Sell beans online.', folder: testCheckout(dataDir) }
      const desk = { deskId: 'development', orgId }
      const made = entry === 'Development desk'
        ? await api.desks.create({ ...desk, answers: { values, seats: { builder: { create: builder } }, power: {} } })
        : undefined
      const builderId = made === undefined ? ctx.bots.create(draft).id : made.agents[0]!.id
      const project = made?.project ?? await api.projects.create({ orgId, name: values.name })
      if (made === undefined) await api.projects.setFolderPath(project.id, values.folder)
      const { id: nodeId, name } = ctx.nodes.self()
      expect(project).toMatchObject({ router: { nodeId, name, moves: true }, autoRun: true })
      expect(ctx.projects.project(earlier.id)).toEqual(earlier)

      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu', prompt: 'Write the menu.', router: true }])
      answer = 'Built the menu.'
      await proposal.decide(true)
      await expect.poll(() => ctx.projects.board(project.id), { timeout: 6_000 }).toEqual([
        expect.objectContaining({ name: 'Menu', ownerNode: nodeId, agentId: builderId, firstStartedAt: expect.any(Number) }),
      ])
      await expect.poll(() => requests.some(request => request.bot.id === builderId), { timeout: 6_000 }).toBe(true)

      if (made !== undefined) {
        const manual = await api.desks.create({ ...desk, answers: {
          values: { ...values, name: 'Manual board' },
          seats: { builder: { agentId: builderId } },
          power: { 'project.autoRun': false },
        } })
        expect(manual.project.router).toMatchObject({ nodeId, moves: true })
        expect(manual.project.autoRun).toBeUndefined()
      }
    } finally { await ctx.fiber.dispose() }
  })

  it('lists routines and applies their proposed changes only after confirmation', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const agent = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' }).id
      const computer = ctx.nodes.self().id
      const draft = {
        projectId: project.id, name: 'Morning checks', prompt: 'Check the shop.', agentId: agent, ownerNode: computer,
        every: { kind: 'daily', hour: 8, minute: 0 } as const, enabled: true, lastRunAt: 0,
      }
      const morning = ctx.projects.saveRoutine(draft)
      const obsolete = ctx.projects.saveRoutine({ ...draft, name: 'Old checks', enabled: false })
      const proposal = await offer(ctx, project.id, [
        { kind: 'routine', name: 'Inventory', prompt: 'Check stock.', acceptance: 'Report shortages.', agent, computer, hours: 6 },
        { kind: 'routine-set', routine: morning.id, enabled: false },
        { kind: 'routine-remove', routine: obsolete.id },
      ])
      expect(requests[0]!.bot.instructions).toContain(JSON.stringify({
        id: morning.id, name: morning.name, agent, computer, schedule: 'daily at 08:00',
        enabled: true, lastRun: '1970-01-01T00:00:00.000Z',
      }))
      expect(requests[0]!.bot.instructions).toContain(JSON.stringify({
        id: obsolete.id, name: obsolete.name, agent, computer, schedule: 'daily at 08:00',
        enabled: false, lastRun: '1970-01-01T00:00:00.000Z',
      }))
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.card).toMatchObject({ rows: [
        { label: 'Create routine Inventory, every 6 hours, for Builder', details: [
          'Computer: ' + ctx.nodes.self().name, 'Check stock.', 'Report shortages.',
        ] },
        { label: 'Pause routine Morning checks' },
        { label: 'Remove routine Old checks' },
      ] })
      expect(ctx.projects.routines(project.id)).toHaveLength(2)
      expect(ctx.projects.routines(project.id)).toEqual(expect.arrayContaining([morning, obsolete]))
      await proposal.decide(true)
      expect(ctx.projects.routines(project.id)).toHaveLength(2)
      expect(ctx.projects.routines(project.id)).toEqual(expect.arrayContaining([
        { ...morning, enabled: false },
        expect.objectContaining({ name: 'Inventory', agentId: agent, ownerNode: computer, acceptance: 'Report shortages.', enabled: true, every: { kind: 'hours', hours: 6 } }),
      ]))
      const resume = await offer(ctx, project.id, [{ kind: 'routine-set', routine: morning.id, enabled: true }])
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.card).toMatchObject({ rows: [{ label: 'Resume routine Morning checks' }] })
      await resume.decide(true)
      expect(ctx.projects.routines(project.id)).toContainEqual(morning)
    } finally { await ctx.fiber.dispose() }
  })

  it('refuses routine proposals with unknown assignments or routines from another project', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const other = ctx.projects.create({ orgId: project.orgId, name: 'Other project' })
      const agent = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' }).id
      const computer = ctx.nodes.self().id
      const foreign = ctx.projects.saveRoutine({
        projectId: other.id, name: 'Other checks', prompt: 'Check stock.', agentId: agent, ownerNode: computer,
        every: { kind: 'hours', hours: 6 }, enabled: true,
      })
      const create = { kind: 'routine', name: 'Inventory', prompt: 'Check stock.', agent, computer, hours: 6 }
      for (const [action, reason] of [
        [{ ...create, computer: 'unknown' }, 'Choose a known computer for the routine.'],
        [{ ...create, agent: 'unknown' }, 'The routine agent is unavailable on ' + ctx.nodes.self().name + '.'],
        [{ kind: 'routine-set', routine: foreign.id, enabled: false }, 'That routine is not in this project.'],
        [{ kind: 'routine-remove', routine: foreign.id }, 'That routine is not in this project.'],
      ] as const) {
        answer = 'PROPOSE: ' + JSON.stringify([action])
        const { turnId } = ctx.sparkyDesk.send(project.id, 'Please change the routine.', true)
        await until(() => ctx.sparkyDesk.history(project.id).some(message => message.id === turnId))
        const reply = ctx.sparkyDesk.history(project.id).find(message => message.id === turnId)
        expect(reply?.card).toBeUndefined()
        expect(reply?.content).toContain('No proposal was made. Action 1: ' + reason)
      }
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    [{ daily: '24:00' }, 'Use HH:MM from 00:00 to 23:59'],
    [{ hours: 0 }, 'Routine hours must be a whole number from 1 to 168'],
    [{ hours: 6, daily: '08:00' }, 'Choose either hours or a daily time'],
  ])('refuses a malformed routine schedule %j', (schedule, reason) => {
    expect(() => parseProposal(JSON.stringify([
      { kind: 'routine', name: 'Inventory', prompt: 'Check stock.', agent: 'a', computer: 'c', ...schedule },
    ]))).toThrow(reason)
  })

  it('parses a daily routine schedule', () => {
    expect(parseProposal('[{"kind":"routine","name":"Inventory","prompt":"Check stock.","agent":"a","computer":"c","daily":"08:05"}]'))
      .toMatchObject([{ every: { kind: 'daily', hour: 8, minute: 5 } }])
  })

  it('parses only explicit valid delivery paths in routine proposals', () => {
    const routine = { kind: 'routine', name: 'Inventory', prompt: 'Write inferred.md.', agent: 'a', computer: 'c', hours: 1 }
    const parse = (fields: object = {}) => parseProposal(JSON.stringify([{ ...routine, ...fields }]))[0]
    expect(parse()).not.toHaveProperty('files')
    expect(parse({ files: [] })).toHaveProperty('files', [])
    expect(parse({ files: ['reports/Stock check.md'] })).toHaveProperty('files', ['reports/Stock check.md'])
    const tooMany = Array.from({ length: FOLDER_DELIVERY_FILES + 1 }, (_, index) => `report-${index}.md`)
    for (const files of [null, 'report.md', ['/report.md'], ['reports/../report.md'], ['report.md', 'report.md'], tooMany]) {
      expect(() => parse({ files })).toThrow('Routine deliverables')
    }
  })

  function recalled(request: RuntimeChatRequest): { actions: { action: unknown; outcome: string }[]; details?: string }[] {
    const prefix = 'Recent project proposal (data): '
    return request.bot.instructions.split('\n').filter(line => line.startsWith(prefix))
      .map(line => JSON.parse(line.slice(prefix.length)))
  }

  it('keeps proposals derived from private notes on a permitted route', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Knowledge, { dir: join(dataDir, 'Knowledge') })
      ctx.runtimes.add({
        ...echo, id: 'proposal-routes',
        status: async () => ({
          ...await echo.status(), id: 'proposal-routes', models: ['on-device', 'online'], defaultModel: 'on-device',
          modelRouteClasses: { 'on-device': 'local', online: 'free' },
        }),
      })
      const sparky = sparkyOf(ctx.bots.list())!
      const { project } = stuck(ctx)
      const marker = 'Confirm the loading dock at Willow Hall.'
      const note = ctx.knowledge.write(`project:${project.id}`, { title: 'Private venue', body: marker })
      ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
      ctx.bots.update(sparky.id, { runtime: 'proposal-routes', model: 'on-device' })
      const action = { kind: 'create', name: 'Venue', prompt: marker, acceptance: 'Report back.' }
      const proposal = await offer(ctx, project.id, [action], undefined, 'Create the venue task.')
      expect(requests[0]?.bot.instructions).toContain(marker)
      expect(ctx.sparkyDesk.history(project.id).find(message => message.id === proposal.id)?.sparkyProposal)
        .toMatchObject([{ action }])

      answer = 'I checked the proposal.'
      ctx.sparkyDesk.send(project.id, 'What was the previous plan?')
      await until(() => ctx.sparkyDesk.history(project.id).length === 4)
      expect(recalled(requests[1]!)).toMatchObject([{ actions: [{ action, outcome: 'pending' }] }])

      ctx.bots.update(sparky.id, { model: 'online' })
      ctx.sparkyDesk.send(project.id, 'What was the previous plan?')
      await until(() => ctx.sparkyDesk.history(project.id).length === 6)
      expect(recalled(requests[2]!)).toEqual([])
      expect(requests[2]?.bot.instructions).not.toContain(marker)
      expect(requests[2]?.messages.map(message => message.content).join('\n')).not.toContain(marker)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['failed', 'cancelled'] as const)('can repeat a %s proposal verbatim after restart', async outcome => {
    let ctx = await core()
    try {
      const { project } = stuck(ctx)
      const agent = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' }).id
      const computer = ctx.nodes.self().id
      const action = { kind: 'create', name: 'Menu', prompt: 'Show “all prices”.\nKeep filters.', acceptance: 'Prices match.\nEmpty menus still load.', agent, computer }
      const first = await offer(ctx, project.id, [action])
      if (outcome === 'cancelled') await first.decide(false)
      else await ctx.sparkyDesk.decideProposal(project.id, first.id, true, 'button', { kind: 'person' }, () => {
        throw new Error('Computer unavailable')
      })
      await ctx.fiber.dispose()
      ctx = await core()
      answer = request => 'Here it is again.\nPROPOSE: ' + JSON.stringify(recalled(request).at(-1)?.actions.map(row => row.action))
      const { turnId } = ctx.sparkyDesk.send(project.id, 'Propose the same task again.')
      await until(() => ctx.sparkyDesk.history(project.id).some(message => message.id === turnId))
      expect(recalled(requests.at(-1)!)).toEqual([{ actions: [{ label: 'Create Menu', action, assignment: { agent, computer }, outcome }] }])
      expect(ctx.sparkyDesk.history(project.id).find(message => message.id === turnId)?.sparkyProposal)
        .toMatchObject([{ action }])
      expect(ctx.projects.board(project.id).some(task => task.name === action.name)).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('can revise one action while copying the other action exactly', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const actions = [
        { kind: 'create', name: 'Menu', prompt: 'Show menu prices.', acceptance: 'Include tax.' },
        { kind: 'create', name: 'Checkout receipt', prompt: 'Retain the receipt.\nKeep its formatting.', acceptance: 'Include the order ID.' },
      ]
      await offer(ctx, project.id, actions)
      answer = request => {
        const original = recalled(request).at(-1)?.actions.map(row => row.action as typeof actions[number]) ?? []
        return 'Here is the revision.\nPROPOSE: ' + JSON.stringify(original.map((action, index) =>
          index === 0 ? { ...action, acceptance: 'Include tax and shipping.' } : action))
      }
      const { turnId } = ctx.sparkyDesk.send(project.id, 'Change only the Menu acceptance to include tax and shipping.')
      await until(() => ctx.sparkyDesk.history(project.id).some(message => message.id === turnId))
      expect(ctx.sparkyDesk.history(project.id).find(message => message.id === turnId)?.sparkyProposal?.map(row => row.action))
        .toEqual([{ ...actions[0], acceptance: 'Include tax and shipping.' }, actions[1]])
    } finally { await ctx.fiber.dispose() }
  })

  it('shortens the oldest proposal first inside the request budget and retains its text in chat', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const old = { kind: 'create', name: 'Old menu', prompt: 'Old menu detail. '.repeat(400).trim(), acceptance: 'Check the old menu.' }
      const latest = { kind: 'create', name: 'Latest receipt', prompt: 'New receipt detail. '.repeat(180).trim(), acceptance: 'Check the latest receipt.' }
      const first = await offer(ctx, project.id, [old])
      await first.decide(true)
      const second = await offer(ctx, project.id, [latest])
      await second.decide(false)
      // Leave room for the compact record alongside the current proposal and computer status. The status names this
      // computer several times, so a long computer name ("zkNexus’s Mac Studio") must still leave room; the old
      // proposal's full text stays far too big to fit, so it is still shortened.
      contextWindow = 7_600
      answer = 'I found both proposals.'
      ctx.sparkyDesk.send(project.id, 'Compare my recent proposals.')
      await until(() => requests.length === 3)
      const request = requests.at(-1)!
      expect(request.bot.instructions).toContain('Test computer (this computer, seen now).')
      const size = [request.bot.instructions, ...request.messages.map(message => message.content)].join('\n\n').length
      expect(Math.ceil(size / 4)).toBeLessThanOrEqual(Math.floor(contextWindow / 2))
      expect(recalled(request)).toMatchObject([
        { actions: [{ label: 'Create Old menu', outcome: 'done' }], details: '[shortened]' },
        { actions: [{ action: latest, outcome: 'cancelled' }] },
      ])
      expect(request.bot.instructions).not.toContain(old.prompt)
      expect(ctx.sparkyDesk.history(project.id).find(message => message.id === first.id)?.sparkyProposal)
        .toMatchObject([{ action: old }])
    } finally { await ctx.fiber.dispose() }
  })

  const wordDecisions = [
    ['yes', true], ['yes please', true], ['ok', true], ['okay', true],
    ['do it', true], ['go ahead', true], ['confirm', true], ['sure', true],
    ['sí', true], ['si', true], ['dale', true], ['hazlo', true],
    ['no', false], ['cancel', false], ['not now', false], ['stop', false],
  ] as const

  it.each(wordDecisions)('handles a plain reply of %s without asking the model', async (word, accept) => {
    const ctx = await core()
    try {
      await ctx.plugin(Log, { dataDir })
      const { project } = stuck(ctx)
      const api = createApi(ctx, { ...host, local: true }).handlers
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu' }])
      const reply = word.toUpperCase() + '! 👍🏽'
      expect(proposalDecision(reply)).toBe(accept)
      const { turnId } = api['projects.sparky.send']!(project.id, reply) as { turnId: string }
      expect(turnId).toBe('result-' + proposal.id)
      const history = () => ctx.sparkyDesk.history(project.id)
      await until(() => history().at(-1)?.id === turnId)
      expect(history().slice(-2)).toMatchObject([
        { role: 'user', content: reply },
        { role: 'assistant', content: accept ? 'Done: Create Menu.' : 'Cancelled' },
      ])
      expect(ctx.projects.board(project.id).some(task => task.name === 'Menu')).toBe(accept)
      expect(history().find(message => message.id === proposal.id)?.card).toMatchObject({ available: false })
      expect(requests).toHaveLength(1)
      const entries = (await ctx.log.query()).entries.filter(entry => entry.event === 'sparky.action')
      expect(entries).toMatchObject([{ by: 'person:window', data: { proposalId: proposal.id, outcome: accept ? 'done' : 'cancelled', via: 'words' } }])
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['Yes, but on the Studio', 'Can you explain?', 'Yes 👍 👎', 'Yes. No', '', 'Adelante'])('does not classify %j as a plain reply', reply => {
    expect(proposalDecision(reply)).toBeUndefined()
  })

  it('sends edits and confirmations without an open proposal to the model', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const api = createApi(ctx, { ...host, local: true }).handlers
      const send = (text: string) => (api['projects.sparky.send']!(project.id, text) as { turnId: string }).turnId
      const history = () => ctx.sparkyDesk.history(project.id)
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu' }])
      answer = request => {
        expect(history().find(message => message.id === proposal.id)?.card).toMatchObject({ available: true })
        expect(JSON.stringify(request.messages)).toContain('Yes but on the Studio')
        return 'I can check that assignment.'
      }
      send('Yes but on the Studio')
      await until(() => history().at(-1)?.content === 'I can check that assignment.')
      expect(history().at(-1)?.content).toBe('I can check that assignment.')
      expect(history().find(message => message.id === proposal.id)?.card).toMatchObject({ available: false })

      answer = 'What would you like to change?'
      send('Yes')
      await until(() => history().at(-1)?.content === answer)
      expect(history().at(-1)?.content).toBe(answer)
      expect(requests).toHaveLength(3)
      expect(ctx.projects.board(project.id)).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('rejects spoken confirmation of a stale proposal and denies confirmations from a view-only device and a linked agent', async () => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      const proposal = await offer(ctx, project.id, [{ kind: 'review-again', task: task.code }])
      const view = createApi(ctx, { ...host, local: false, scope: 'view' }).handlers
      const agent = createApi(ctx, { ...host, local: false, peer: 'peer', asking: {
        for: { kind: 'agent', agentId: 'builder' }, scope: 'act',
      } }).handlers
      for (const api of [view, agent]) expect(() => api['projects.sparky.send']!(project.id, 'Yes')).toThrow()
      const history = () => ctx.sparkyDesk.history(project.id)
      expect(history().at(-1)).toMatchObject({ id: proposal.id, card: { available: true } })
      ctx.projects.record(task.id, { status: 'Backlog' })
      const api = createApi(ctx, { ...host, local: true }).handlers
      expect(() => api['projects.sparky.send']!(project.id, 'Yes', proposal.id)).toThrow('no longer available')
      expect(history().at(-1)?.card).toMatchObject({ available: false })
      expect(requests).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('shows no reference note for existing files, functions and a named flow', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ name: 'Desks', orgId: ctx.orgs.active() })
      const folder = join(dataDir, 'project')
      mkdirSync(join(folder, 'src'), { recursive: true })
      writeFileSync(join(folder, 'src', 'desks.ts'), 'export function publishFlow() {}')
      ctx.projects.setFolder(project.id, folder)

      const { id } = await offer(ctx, project.id, [{
        kind: 'create', name: 'Validate desks',
        prompt: 'Update `./src/desks.ts` and `publishFlow()` in the existing publish flow. Create `src/validation.ts`.',
      }])
      const reply = ctx.sparkyDesk.history(project.id).find(message => message.id === id)
      expect(reply?.card).toMatchObject({ kind: 'proposal', intro: 'Here is what I suggest.', available: true })
    } finally { await ctx.fiber.dispose() }
  })

  it('lists missing references on a project proposal and still lets the person confirm it', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ name: 'Desks', orgId: ctx.orgs.active() })
      const folder = join(dataDir, 'project')
      mkdirSync(folder)
      writeFileSync(join(folder, 'desks.ts'), 'export function serializeDeskForPublish() {}')
      mkdirSync(join(dataDir, 'outside'))
      writeFileSync(join(dataDir, 'outside', 'download.ts'), 'export function parseDownloadedDesk() {}')
      symlinkSync(join(dataDir, 'outside'), join(folder, 'linked'))
      ctx.projects.setFolder(project.id, folder)
      const prompt = 'Connect `serializeDeskForPublish` and `parseDownloadedDesk()` in src/desks.ts to the existing publish and download flows.'
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Validate desks', prompt }])
      const reply = ctx.sparkyDesk.history(project.id).find(message => message.id === proposal.id)
      const note = 'Not found in the local project folder: file src/desks.ts, function parseDownloadedDesk, flow publish, flow download.'
      expect(reply?.card).toMatchObject({ kind: 'proposal', available: true, intro: expect.stringContaining(note) })
      expect(reply?.content).toContain(note)
      await proposal.decide(true)
      expect(ctx.projects.board(project.id)).toEqual([expect.objectContaining({ name: 'Validate desks', prompt })])
    } finally { await ctx.fiber.dispose() }
  })

  const peer = { id: 'omarchy', name: 'Omarchy', url: 'http://omarchy', state: 'online' as const, linkedAt: 0, queued: [] }
  const peerBots = [
    { id: 'sparky', name: 'Sparky', runtime: 'local', role: 'coordinator' },
    { id: 'codex', name: 'Codex', runtime: 'codex', role: 'builder' },
  ]

  function linkPeer(ctx: Context) {
    const folder = join(dataDir, 'nodes', peer.id)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'cache.json'), JSON.stringify({ bots: peerBots }))
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
    vi.spyOn(ctx.roster, 'list').mockReturnValue([{ nodeId: peer.id, name: peer.name, busy: 0, agents: peerBots.slice(0, 1) }])
    return vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method) => {
      if (method === 'projects.folderReady') return true
      if (method === 'bots.list') return peerBots
      if (method === 'tasks.work') return []
      if (method === 'nodes.load') return { memoryPressure: true, latest: null, series: [] }
      throw new Error('Unavailable in test')
    })
  }

  it.each(['project', 'Home'])('shows live Mac Studio builders and explains full and offline computers in %s chat', async chat => {
    const ctx = await core(true)
    try {
      const project = ctx.projects.setAccess(ctx.projects.create({ name: 'Coffee shop', orgId: ctx.orgs.active() }).id, 'full')
      const studio = { ...peer, id: 'studio', name: 'Mac Studio', pressure: true }
      const mini = { ...peer, id: 'mini', name: 'Mac mini' }
      const leftOut = { ...peer, id: 'left-out', name: 'Left-out computer' }
      ctx.projects.update(project.id, { excludedBuildNodes: [leftOut.id], excludedBuildAgents: [studio.id + ':codex-8'] })
      const full = { ...peer, id: 'full', name: 'Full computer' }
      const noFolder = { ...peer, id: 'no-folder', name: 'Computer without a folder' }
      const noStatus = { ...peer, id: 'no-status', name: 'Computer without live status' }
      const denied = { ...peer, id: 'denied', name: 'Computer with denied access' }
      const offline = { ...peer, state: 'offline' as const }
      const working = chat === 'Home' ? 2 : 1
      const builders = Array.from({ length: 8 }, (_, index) => ({
        id: 'codex-' + (index + 1), name: 'Codex ' + (index + 1), runtime: 'codex',
        role: 'builder', accessLevels: ['full' as const], free: index >= working,
      }))
      const advertised = [...builders,
        { id: 'reviewer', name: 'Ollama Reviewer', runtime: 'ollama', role: 'reviewer', free: true },
        { id: 'ask-only', name: 'Ask-only Agent', runtime: 'echo', role: 'builder', accessLevels: ['ask' as const], free: true },
      ]
      const deniedBuilder = { ...builders[0]!, name: 'Denied Codex', free: false,
        buildAccessNotice: 'Access check failed for running the project check.' }
      const refusedBuilder = { ...builders[1]!, name: 'Refused Codex' }
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([studio, mini, full, noFolder, noStatus, denied, offline, leftOut])
      // The stale announcement lacks the project's access setting and the newer builders.
      vi.spyOn(ctx.roster, 'list').mockReturnValue([...[studio, mini, offline].map(node => ({
        nodeId: node.id, name: node.name, busy: 0, agents: builders.slice(0, 3).map(bot => ({ ...bot, accessLevels: ['ask' as const] })),
      })), {
        nodeId: noStatus.id, name: noStatus.name, busy: 0, fullAccessProjects: [project.id],
        agents: advertised.map(bot => ({ ...bot, role: 'builder', accessLevels: ['full'] })),
      }])
      vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method) => {
        if (method === 'projects.folderReady') return nodeId !== noFolder.id && nodeId !== noStatus.id
        if (method === 'bots.list') return nodeId === studio.id ? advertised : builders
        if (method === 'tasks.work') return []
        if (method === 'nodes.load') return { memoryPressure: false }
        if (method === 'router.status' && nodeId !== noStatus.id) return {
          version: nodeId === leftOut.id ? ROUTING_VERSION - 1 : ROUTING_VERSION, at: Date.now(), nodeId, name: nodeId,
          stopped: false, updating: nodeId === mini.id, updatePending: false, takes: true,
          limit: 8, working: nodeId === studio.id ? working : nodeId === full.id ? 7 : 0,
          queued: nodeId === full.id ? 1 : 0, builders: nodeId === denied.id ? [deniedBuilder, refusedBuilder] : advertised,
          projects: { [project.id]: { folder: nodeId !== noFolder.id, held: false,
            ...(nodeId === denied.id ? { accessFailures: {
              [deniedBuilder.id]: deniedBuilder.buildAccessNotice,
              [refusedBuilder.id]: 'Permission to run commands was denied.',
            } } : {}),
            builders: nodeId === denied.id ? [] : advertised.map(bot => bot.id) } },
        } satisfies RouterStatus
        throw new Error('Unavailable in test')
      })

      const action = { kind: 'create', name: 'Menu', computer: studio.id, agent: 'codex-8' }
      const proposal = chat === 'Home'
        ? await offerAtHome(ctx, [{ ...action, project: project.id }], 'Add Menu to Coffee shop for a free Codex on Mac Studio.')
        : await offer(ctx, project.id, [action])
      if ('reply' in proposal) {
        expect(project.router).toBeUndefined()
        expect(requests.at(-1)?.bot.instructions).toContain('Router: Nobody')
        expect(proposal.reply?.card).toMatchObject({ kind: 'proposal', available: true, rows: [
          { details: expect.arrayContaining(['Fixed assignment: Mac Studio']) },
        ] })
        expect(ctx.projects.board(project.id)).toHaveLength(0)
      }
      const brief = requests.at(-1)?.bot.instructions.split('Build availability:\n')[1]
      expect(brief).toContain('Mac Studio [studio]: ' + builders.slice(working, -1).map(bot => bot.name + ' [' + bot.id + ']').join(', '))
      expect(brief).toContain('Kept out of building in Project settings: Codex 8.')
      expect(brief).not.toContain('Codex 8 [codex-8]')
      expect(brief).toContain('Mac mini [mini]: updating')
      expect(brief?.split('\n').find(line => line.startsWith('Left-out computer'))).toBe('Left-out computer [left-out]: Left out in Project settings')
      expect(brief).toContain('Full computer [full]: no free slot')
      expect(brief).toContain('Computer without live status [no-status]: status not received yet')
      expect(brief?.split('\n').find(line => line.startsWith(noStatus.name))).not.toContain('no builder')
      expect(brief).toContain('Computer with denied access [denied]: project permissions Denied Codex: Access check failed for running the project check.')
      expect(brief).not.toMatch(/Ollama Reviewer|Ask-only Agent/)
      expect(brief).toContain('Omarchy [omarchy]: not answering')
      await proposal.decide(true)
      const menu = ctx.projects.board(project.id).find(task => task.name === 'Menu')
      expect(menu).toMatchObject({ ownerNode: studio.id })
      expect(menu?.agentId).toBe(chat === 'Home' ? undefined : 'codex-' + (working + 1))
      expect(menu?.pin).toEqual(chat === 'Home' ? { nodeId: studio.id } : undefined)
      if (chat === 'project') {
        const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
        const charts = await api['projects.sparky.workload']!(project.id) as WorkloadCharts
        const readWorkload = vi.fn(async () => charts)
        for (const [question, modelReply, dashboard] of [
          ['Which builders are free right now on the Mac Studio and the Mac mini?', 'Ollama Reviewer and Ask-only Agent are free.\nWORKLOAD:', false],
          ['Who can take a task?', 'BUILDERS:', false],
          ['Who has room for the next build?', 'BUILDERS:', false],
          ['Which builders are free? Show me the charts too.', 'WORKLOAD:', true],
          ['Show me the workload dashboard.', 'Here is the workload.\nWORKLOAD:', true],
        ] as const) {
          answer = modelReply
          const { turnId } = ctx.sparkyDesk.send(project.id, question, true, AT_THE_WINDOW, readWorkload)
          const history = () => ctx.sparkyDesk.history(project.id)
          await until(() => history().some(message => message.id === turnId))
          const reply = history().find(message => message.id === turnId)!
          expect(reply.card?.kind).toBe(dashboard ? 'workload' : undefined)
          if (question.startsWith('Show')) {
            expect(reply.content).toBe('Here is the workload.')
          } else {
            expect(reply.content).toContain('Mac Studio: 1 of 8 slots in use; free: ' + builders.slice(1, -1).map(bot => bot.name).join(', ') + '. Kept out of building in Project settings: Codex 8.')
            expect(reply.content).toContain('Mac mini: 0 of 8 slots in use (updating).')
            expect(reply.content).toContain('Left-out computer: slots unknown (Left out in Project settings).')
            expect(reply.content).toContain('Full computer: 8 of 8 slots in use (no free slot).')
            expect(reply.content).toContain('Computer without a folder: 0 of 8 slots in use (no folder).')
            expect(reply.content).toContain('Computer without live status: slots unknown (status not received yet).')
            expect(reply.content).toContain('Computer with denied access: 0 of 8 slots in use (project permissions). Denied Codex: Access check failed for running the project check.')
            expect(reply.content).toContain('Refused Codex: Permission to run commands was denied.')
            expect(reply.content).toContain('Omarchy: offline (slots unknown).')
            expect(reply.content).not.toMatch(/Ollama Reviewer|Ask-only Agent/)
          }
        }
        expect(readWorkload).toHaveBeenCalledTimes(2)
      }
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    ['refresh returns a free slot', 2, 'Omarchy: 0 of 1 slots in use; free: Codex.'],
    ['refresh gets no reply', 2, 'Sparky cannot see Omarchy yet (slots unknown). The last builder report is out of date.'],
    ['the full report is fresh', 1, 'Omarchy: 1 of 1 slots in use (no free slot).'],
  ] as const)('reports builder availability after restart when %s', async (scenario, statusReads, expected) => {
    const ctx = await core(true)
    try {
      ctx.nodes.rename('Local test computer')
      const project = ctx.projects.create({ name: 'Coffee shop', orgId: ctx.orgs.active() })
      const studio = { ...peer, id: 'studio', name: 'Mac Studio' }
      const builder = { id: 'codex', name: 'Codex', runtime: 'codex', role: 'builder', accessLevels: ['ask' as const], free: false }
      const full: RouterStatus = {
        version: ROUTING_VERSION, at: Date.now(), nodeId: peer.id, name: peer.name,
        stopped: false, updating: false, updatePending: false, takes: true,
        limit: 1, working: 1, queued: 0, builders: [builder],
        projects: { [project.id]: { folder: true, held: false, builders: [builder.id] } },
      }
      const readStatus = vi.fn<() => Promise<RouterStatus>>().mockRejectedValue(new Error('No reply in test'))
      readStatus.mockResolvedValueOnce(statusReads === 1 ? full : { ...full, at: full.at - ROUTER_STATUS_MAX_AGE_MS - 1 })
      if (scenario === 'refresh returns a free slot') {
        readStatus.mockImplementationOnce(async () => ({ ...full, at: Date.now(), working: 0, builders: [{ ...builder, free: true }] }))
      }
      vi.spyOn(ctx.work, 'builderStatus').mockReturnValue({ cores: 8, limit: 1, running: 1, queued: 0 })
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer, studio])
      const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (id, method) => {
        if (method === 'router.status') {
          return id === peer.id ? readStatus() : { ...full, nodeId: studio.id, name: studio.name }
        }
        if (method === 'bots.list') return peerBots
        if (method === 'tasks.work') return []
        throw new Error('Unavailable in test')
      })

      answer = 'BUILDERS:'
      const { turnId } = ctx.sparkyDesk.send(project.id, 'Which builders are free right now?', false)
      const reply = () => ctx.sparkyDesk.history(project.id).find(message => message.id === turnId)
      await until(() => reply() !== undefined)
      const lines = reply()!.content.split('\n')
      expect(readStatus).toHaveBeenCalledTimes(statusReads)
      expect(call.mock.calls.filter(([id, method]) => id === studio.id && method === 'router.status')).toHaveLength(1)
      expect(lines.filter(line => line.includes(peer.name))).toEqual([expected])
      expect(lines).toContain('Mac Studio: 1 of 1 slots in use (no free slot).')
      expect(lines.includes('Nothing is ready to build.')).toBe(scenario === 'refresh returns a free slot')
    } finally { await ctx.fiber.dispose() }
  })

  it('explains model and memory barriers and only suggests verified eligible builders in chat', async () => {
    const ctx = await core(true)
    try {
      const project = ctx.projects.create({ name: 'Coffee shop', orgId: ctx.orgs.active() })
      const supported = { ...peer, id: 'supported', name: 'Current node' }
      const lowMemory = { ...peer, id: 'low-memory', name: 'Memory node' }
      const stale = { ...peer, id: 'stale', name: 'Stale node' }
      const excluded = { ...peer, id: 'excluded', name: 'Excluded node' }
      ctx.projects.update(project.id, { excludedBuildNodes: [excluded.id], excludedBuildAgents: [supported.id + ':skipped'] })
      const makeBuilder = (name: string, id: string, model: string, modelState?: RouterStatus['builders'][number]['modelState']) => ({
        name, id, model, modelState, runtime: 'codex', role: 'builder', accessLevels: ['ask' as const], free: true,
      })
      const ready = makeBuilder('Ready builder', 'ready', 'fast-model', 'ready')
      const large = { ...makeBuilder('Local builder', 'large', 'large-model', 'memory'), modelUnavailable: true as const }
      const missing = { ...makeBuilder('Configured builder', 'missing', 'absent-model', 'not-listed'), modelUnavailable: true as const }
      const legacy = { ...makeBuilder('Legacy builder', 'legacy', 'unknown-model'), modelUnavailable: true as const }
      const skipped = { ...makeBuilder('Skipped builder', 'skipped', 'skipped-model', 'memory'), modelUnavailable: true as const }
      const denied = { ...makeBuilder('Denied builder', 'denied', 'denied-model', 'ready'), accessLevels: ['full' as const] }
      const outside = makeBuilder('Unshared builder', 'outside', 'unshared-model', 'ready')
      const oldBuilder = makeBuilder('Stale builder', 'old', 'stale-model', 'ready')
      const use = (node: typeof peer, builders: RouterStatus['builders'], projectBuilders = builders.map(bot => bot.id)): RouterStatus => ({
        version: ROUTING_VERSION, at: Date.now(), nodeId: node.id, name: node.name,
        stopped: false, updating: false, updatePending: false, takes: true, limit: 2, working: 0, queued: 0, builders,
        projects: { [project.id]: { held: false, folder: true, builders: projectBuilders } },
      })
      const reports = {
        [supported.id]: use(supported, [ready, large, missing, legacy, skipped, denied, outside], ['ready', 'large', 'missing', 'legacy', 'skipped', 'denied']),
        [lowMemory.id]: { ...use(lowMemory, [makeBuilder('Held builder', 'held', 'held-model', 'ready')]),
          memory: { freePercent: 12, at: Date.now() } },
        [stale.id]: { ...use(stale, [oldBuilder]), at: Date.now() - ROUTER_STATUS_MAX_AGE_MS - 1000 },
        [excluded.id]: use(excluded, [makeBuilder('Excluded builder', 'excluded', 'excluded-model', 'ready')]),
      }
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([supported, lowMemory, stale, excluded])
      const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (id, method) => {
        if (method === 'router.status') return reports[id]
        if (method === 'bots.list' || method === 'tasks.work') return []
        throw new Error('Unavailable in test')
      })

      answer = 'Choose an unverifiable model.'
      const { turnId } = ctx.sparkyDesk.send(project.id, '¿Qué modelos pueden usar los agentes con memoria disponible?', false)
      const reply = () => ctx.sparkyDesk.history(project.id).find(message => message.id === turnId)
      await until(() => reply() !== undefined)
      const content = reply()!.content
      expect(content).toContain('Local builder (large-model): the node reports insufficient memory for this model.')
      expect(content).toContain('Configured builder (absent-model): the node does not list this model as available.')
      expect(content).toContain('Legacy builder (unknown-model): the node reports no ready model.')
      expect(content).toContain('Memory node: 0 of 2 slots in use (no free slot). Memory node had 12% free memory')
      expect(content).toContain('Sparky cannot see Stale node yet (slots unknown). The last builder report is out of date.')
      expect(content).toContain('Available builders with confirmed models: Ready builder on Current node (fast-model).')
      expect(content).not.toMatch(/held-model|stale-model|excluded-model|skipped-model|denied-model|unshared-model|unverifiable/)
      expect(call.mock.calls.every(([, method]) => !['tasks.start', 'tasks.update', 'router.handover', 'bots.update'].includes(method))).toBe(true)
      expect(ctx.projects.board(project.id)).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('explains ready work waiting with the routing computer’s task and computer reasons', async () => {
    const ctx = await core(true)
    try {
      const project = ctx.projects.create({ name: 'Coffee shop', orgId: ctx.orgs.active() })
      const mini = { ...peer, id: 'mini', name: 'Mac mini' }
      const studio = { ...peer, id: 'studio', name: 'Mac Studio' }
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer, mini, studio])
      ctx.projects.setRouter(project.id, { nodeId: peer.id, name: peer.name, moves: true })
      ctx.projects.setAutoRun(project.id, true)
      const waiting = ctx.projects.createTask({ projectId: project.id, name: 'Menu', ownerNode: peer.id, pin: true })
      const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method) => {
        if (method === 'router.overview') return {
          lastLook: { at: Date.now(), durationMs: 10, ready: 1, unanswered: [] },
          projects: [{ id: project.id, name: project.name, moves: true, reviewHold: { held: [], open: [] },
            whyNot: { [peer.id]: 'no free slot', [mini.id]: null, [studio.id]: 'on trial' },
            waiting: [{ taskId: waiting.id, reason: 'pinned' }] }],
          statuses: {}, decisionsLastHour: 0,
        }
        if (method === 'router.status') return {
          version: ROUTING_VERSION, at: Date.now(), nodeId, name: nodeId,
          stopped: false, updating: false, updatePending: false, takes: true,
          limit: 1, working: nodeId === peer.id ? 1 : 0, queued: 0,
          builders: [{ id: 'codex', name: 'Codex', runtime: 'codex', role: 'builder', free: nodeId !== peer.id }],
          projects: { [project.id]: { folder: true, held: false, builders: ['codex'] } },
        } satisfies RouterStatus
        if (method === 'bots.list' || method === 'tasks.work') return []
        throw new Error('Unavailable in test')
      })
      answer = 'The board is waiting.'
      const { turnId } = ctx.sparkyDesk.send(project.id, 'Why are ready tasks waiting?', false)
      const reply = () => ctx.sparkyDesk.history(project.id).find(message => message.id === turnId)
      await until(() => reply() !== undefined)
      expect(call).toHaveBeenCalledWith(peer.id, 'router.overview', [], AT_THE_WINDOW)
      expect(reply()?.content).toContain('Ready tasks are waiting while another computer has free builders.')
      expect(reply()?.content).toContain(peer.name + ': 1 of 1 slots in use (no free slot).')
      expect(reply()?.content).toContain('Mac mini: 0 of 1 slots in use; free: Codex.')
      expect(reply()?.content).toContain('Mac Studio: router reports on trial.')
      expect(reply()?.content).toContain(waiting.code + ' Menu (pinned)')
    } finally { await ctx.fiber.dispose() }
  })

  it('copies agents on a linked computer only after confirmation and can assign a copy in the next turn', async () => {
    const ctx = await core(true)
    const studioDir = join(dataDir, 'studio')
    const studio = await core(true, studioDir)
    const port = await freePort()
    const remote = new RemoteAccess(studio, { dataDir: studioDir, webRoot: join(studioDir, 'web'), port })
    try {
      const project = ctx.projects.create({ name: 'Coffee shop', orgId: ctx.orgs.active() })
      studio.projects.adopt(project)
      studio.projects.setFolder(project.id, testCheckout(studioDir))
      studio.effect(() => studio.runtimes.add({ ...echo, id: 'codex', accessLevels: ['ask'] }))
      const source = studio.bots.create({
        name: 'Codex 4', role: 'builder', runtime: 'codex', model: 'm', effort: 'high',
        instructions: 'Use the repository skills.', dailyTokens: 12_000,
      })
      studio.bots.create({ ...source, name: 'Codex 6' })
      await studio.chats.setFolder(source.id, studioDir)
      await remote.enable()
      const computer = await linkComputers(ctx.nodes, remote)
      await until(() => ctx.nodes.list().some(node => node.id === computer.id && node.state === 'online'))
      await ctx.nodes.call(computer.id, 'bots.list', [], AT_THE_WINDOW)
      await expect(ctx.nodes.call(computer.id, 'bots.copy', [source.id, ['Background copy']], BY_ITSELF)).rejects.toThrow(NOT_FROM_A_DEVICE)
      const linked = createApi(studio, { ...host, local: false, device: 'Coordinator', scope: 'coordinate', manageAgents: true }).handlers
      expect(() => linked['bots.copy']!(source.id, ['Coordinator copy'])).toThrow(NOT_FROM_A_DEVICE)
      expect(() => parseProposal(JSON.stringify([{ kind: 'copy-agent', computer: computer.id, source: source.id, count: 2, access: 'full' }]))).toThrow('unsupported field')

      // Delay announcements so the RPC reply itself must make the copies available.
      const receiver = ctx.nodes as unknown as { receive: (nodeId: string, event: CoreEvent) => void }
      const receive = receiver.receive.bind(receiver)
      vi.spyOn(receiver, 'receive').mockImplementation((nodeId, event) => {
        if (event.type !== 'bots') receive(nodeId, event)
      })
      const announcement = { nodeId: computer.id, name: computer.name, busy: 0, agents: [
        { id: source.id, name: source.name, role: source.role, runtime: source.runtime, accessLevels: ['ask' as const], business: ctx.orgs.list()[0]!.name },
      ] }
      vi.spyOn(ctx.roster, 'list').mockReturnValue([announcement])
      const before = studio.bots.list()
      const action = { kind: 'copy-agent', computer: computer.id, source: source.id, count: 2, addToTeam: true }
      const canceled = await offer(ctx, project.id, [action])
      expect(studio.bots.list()).toEqual(before)
      await canceled.decide(false)
      expect(studio.bots.list()).toEqual(before)

      const approved = await offer(ctx, project.id, [action, { ...action, count: undefined, names: ['Evening builder'] }])
      expect(ctx.sparkyDesk.history(project.id).find(message => message.id === approved.id)?.content).toContain('Codex 5, Codex 7')
      expect(studio.bots.list()).toEqual(before)
      await approved.decide(true)
      const copies = studio.bots.list().slice(before.length)
      expect(copies.map(bot => bot.name)).toEqual(['Codex 5', 'Codex 7', 'Evening builder'])
      expect(ctx.nodes.knownBots(computer.id)).toEqual(expect.arrayContaining(copies))
      for (const copy of copies) {
        expect(copy).toMatchObject({
          runtime: source.runtime, model: source.model, role: source.role, orgId: source.orgId,
          instructions: source.instructions, dailyTokens: source.dailyTokens, effort: source.effort,
        })
        expect(studio.chats.access(copy.id)).toBe(studio.chats.access(source.id))
        expect(studio.chats.folder(copy.id)).toBeUndefined()
      }
      expect(studio.chats.folder(source.id)).toBe(studioDir)
      expect(ctx.projects.project(project.id)?.team?.map(seat => seat.agentId)).toEqual(copies.map(bot => bot.id))
      const candidates = assignments(ctx, project).find(node => node.id === computer.id)?.candidates
      expect(candidates).toEqual(expect.arrayContaining(copies.map(bot => expect.objectContaining({ id: bot.id, accessLevels: ['ask'] }))))
      expect(assignments(ctx, { ...project, access: 'full' }).find(node => node.id === computer.id)?.candidates).toEqual([])

      const assignment = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu', computer: computer.id, agent: copies[0]!.id }])
      expect(requests.at(-1)?.bot.instructions.split('Build availability:\n')[1]).toContain(computer.name + ' [' + computer.id + ']: status not received yet')
      await assignment.decide(true)
      expect(ctx.projects.board(project.id)).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'Menu', agentId: copies[0]!.id, ownerNode: computer.id }),
      ]))
    } finally {
      await remote.dispose()
      await ctx.fiber.dispose()
      await studio.fiber.dispose()
    }
  })

  it('rechecks local copy names at confirmation and creates the batch only when all names are free', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ name: 'Coffee shop', orgId: ctx.orgs.active() })
      const source = ctx.bots.create({ name: 'Codex 4', role: 'builder', runtime: 'echo', model: 'm', instructions: '' })
      const action = { kind: 'copy-agent', computer: ctx.nodes.self().id, source: source.id, names: ['Codex 5', 'Codex 6'] }
      const stale = await offer(ctx, project.id, [action])
      ctx.bots.create({ ...source, name: 'Codex 6' })
      await stale.decide(true)
      expect(ctx.bots.list().some(bot => bot.name === 'Codex 5')).toBe(false)
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toContain('already exists')

      const current = await offer(ctx, project.id, [{ ...action, names: ['Codex 5'] }])
      await current.decide(true)
      expect(ctx.bots.list().find(bot => bot.name === 'Codex 5')).toMatchObject({ model: source.model, runtime: source.runtime })
      expect(ctx.projects.project(project.id)?.team).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  async function offerAtHome(ctx: Context, actions: unknown[], message = 'Please make these changes.', intro = 'Here is what I suggest.') {
    answer = intro + '\nPROPOSE: ' + JSON.stringify(actions)
    const api = createApi(ctx, { ...host, local: true }).handlers
    const client = buildApi(async <T>(method: string, ...args: unknown[]) => await api[method]!(...args) as T, () => () => {})
    const sparky = sparkyOf(ctx.bots.list())!
    const { turnId } = api['home.send']!(message) as { turnId: string }
    const history = () => ctx.chats.history(sparky.id)
    await until(() => history().at(-1)?.role === 'assistant')
    return {
      reply: history().at(-1), history,
      decide: async (accept: boolean, via = 'button') => api['home.decideProposal']!(turnId, accept, via),
      retryProject: (projectId: string) => client.home.retryProject(turnId, projectId),
    }
  }

  it.each(['Home', 'project'])('sends a Review task back to its builder after confirmation in %s chat', async chat => {
    const ctx = await core(true)
    try {
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Coffee shop' })
      const builder = ctx.bots.create({ name: 'Checkout builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Checkout page', agentId: builder.id, status: 'Review' })
      const start = vi.spyOn(ctx.work, 'start')
      const note = 'Fix the checkout total for discounted orders.'
      const home = chat === 'Home'
      const request = (home ? 'Sparky Admin, could you please send ' + task.code + ' back' : 'Please send back the task ' + task.code)
        + ' to its builder with this note: ' + note
      const target = home ? { project: project.id, task: task.code } : { task: task.code }
      answer = runtimeRequest => {
        if (home && requests.length === 1) {
          return 'The app adds the send-back when you confirm.\nPROPOSE: '
            + JSON.stringify([{ ...target, kind: 'update', prompt: note }])
        }
        if (home) expect(runtimeRequest.bot.instructions).toContain('Copy the person’s feedback into the send-back note.')
        return 'PROPOSE: ' + JSON.stringify([{ ...target, kind: 'send-back', note }])
      }
      const api = createApi(ctx, { ...host, local: true }).handlers
      const { turnId } = (home ? api['home.send']!(request) : api['projects.sparky.send']!(project.id, request)) as { turnId: string }
      const chatId = home ? sparkyOf(ctx.bots.list())!.id : sparkyChatId(project.id)
      const reply = () => ctx.chats.history(chatId).find(message => message.id === turnId)
      await until(() => reply() !== undefined)
      expect(requests[0]?.bot.instructions).toContain(home
        ? '{"project":"project-id","kind":"send-back","task":"TASK-2"'
        : '{"kind":"send-back","task":"TASK-2","note":"the person’s feedback"}')
      expect(reply()?.card).toMatchObject({ kind: 'proposal', available: true, rows: [
        { label: expect.stringContaining('Send back ' + task.code), details: [note] },
      ] })
      expect(reply()?.content).not.toContain('The app adds the send-back')
      expect(ctx.projects.task(task.id)?.status).toBe('Review')
      expect(start).not.toHaveBeenCalled()

      if (home) await api['home.decideProposal']!(turnId, true, 'button')
      else await api['projects.sparky.decideProposal']!(project.id, turnId, true, 'button')
      expect(start).toHaveBeenCalledExactlyOnceWith(task.id, AT_THE_WINDOW.for)
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'In progress', agentId: builder.id, feedback: note, feedbackBy: 'person' })
    } finally { await ctx.fiber.dispose() }
  })

  it('drops the send-back promise when Home cannot make the requested card', async () => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      const offered = await offerAtHome(ctx, [{ project: project.id, task: task.code, kind: 'update', priority: 'High' }],
        'Send back ' + task.code + '.', 'The app adds the send-back when you confirm.')
      expect(offered.reply?.card).toBeUndefined()
      expect(offered.reply?.content).toContain('No send-back was proposed for ' + task.code)
      expect(offered.reply?.content).not.toContain('when you confirm')
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', priority: task.priority })
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['Home', 'project'])('releases a waiting task to the routing computer without changing its waits in %s chat', async chat => {
    const ctx = await core(true)
    try {
      const { project, task: parent } = stuck(ctx)
      const outsideProject = ctx.projects.create({ orgId: project.orgId, name: 'Catalogue' })
      const outsideParent = ctx.projects.createTask({ projectId: outsideProject.id, name: 'Update discounts' })
      const self = ctx.nodes.self()
      ctx.projects.setRouter(project.id, { nodeId: self.id, name: self.name, moves: true })
      linkPeer(ctx)
      const task = ctx.projects.createTask({
        projectId: project.id, name: 'Menu', agentId: 'codex', ownerNode: peer.id, parents: [parent.id],
        outsideWaits: [{ projectId: outsideProject.id, task: outsideParent.id }],
      }, AT_THE_WINDOW.for)
      expect(task.pin).toEqual({ nodeId: peer.id, agentId: 'codex' })
      const release = { kind: 'update', task: task.code, router: true }
      const request = 'Release ' + task.code + ' from its fixed agent and let the routing computer place it.'
      const proposal = chat === 'Home'
        ? await offerAtHome(ctx, [{ project: project.id, ...release }], request)
        : await offer(ctx, project.id, [release], undefined, request)
      const reply = chat === 'Home' ? ctx.chats.history(sparkyOf(ctx.bots.list())!.id).at(-1)
        : ctx.sparkyDesk.history(project.id).at(-1)
      expect(reply?.card).toMatchObject({ kind: 'proposal', rows: [
        { label: expect.stringContaining('Let the routing computer place ' + task.code) },
      ] })
      expect(ctx.projects.task(task.id)?.pin).toEqual(task.pin)
      await proposal.decide(true)

      const released = ctx.projects.task(task.id)!
      expect(released).toMatchObject({
        status: 'Backlog', ownerNode: self.id, parents: [parent.id],
        outsideWaits: [{ projectId: outsideProject.id, taskId: outsideParent.id }],
        placement: { at: expect.any(Number) },
      })
      expect(released.pin).toBeUndefined()
      expect(released.agentId).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['Home', 'project'])('keeps the full %s reply above the reason a task move was refused', async chat => {
    const ctx = await core(true)
    try {
      const { project, task } = stuck(ctx)
      linkPeer(ctx)
      const api = createApi(ctx, { ...host, local: true }).handlers
      const intro = 'Checkout is waiting on review.\n\nThe rest of the work can continue here.'
      const action = { kind: 'update', task: task.code, computer: peer.id, agent: 'codex' }
      const request = 'Give me the whole picture and move Checkout page to Omarchy.'
      const home = chat === 'Home'
      answer = intro + '\nPROPOSE: ' + JSON.stringify([home ? { ...action, project: project.id } : action])
      const { turnId } = (home ? api['home.send']!(request) : api['projects.sparky.send']!(project.id, request)) as { turnId: string }
      const reply = () => ((home ? api['chats.history']!(sparkyOf(ctx.bots.list())!.id)
        : api['projects.sparky.history']!(project.id)) as ChatMessage[]).find(message => message.id === turnId)
      await until(() => reply() !== undefined)
      expect(reply()?.content).toBe(intro + '\n\nNo proposal was made. Action 1: '
        + task.code + ' Checkout page has already started and cannot be moved to another computer.')
      expect(reply()?.card).toBeUndefined()
      expect(ctx.projects.task(task.id)?.ownerNode).toBe(task.ownerNode)
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps the usual reply and confirmation card when all actions pass validation', async () => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      const intro = 'Checkout is in review.\n\nHere are the planning changes I suggest.'
      const { id } = await offer(ctx, project.id, [
        { kind: 'update', task: task.code, priority: 'High' },
        { kind: 'create', name: 'Menu' },
      ], intro)
      const reply = ctx.sparkyDesk.history(project.id).find(message => message.id === id)
      const change = 'Change ' + task.code + ' Checkout page'
      expect(reply?.content).toBe(`${intro}\n\n${change}. Create Menu. Say yes or choose Do it to confirm.`)
      expect(reply?.card).toMatchObject({ kind: 'proposal', intro, available: true, rows: [
        { label: change, details: ['Priority: High'] },
        { label: 'Create Menu', details: [] },
      ] })
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps an older Home proposal confirmable across unrelated replies and other proposals', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const sparky = sparkyOf(ctx.bots.list())!
      const first = await offerAtHome(ctx, [{ project: project.id, kind: 'create', name: 'Menu' }])
      answer = 'The project is doing well.'
      const { turnId } = ctx.sparkyDesk.sendHome('How is the project doing?')
      await until(() => first.history().at(-1)?.id === turnId)
      const second = await offerAtHome(ctx, [{ project: project.id, kind: 'create', name: 'Prices' }])
      const card = (id: string | undefined) => ctx.sparkyDesk.chatHistory(sparky.id, true).find(message => message.id === id)?.card
      expect(card(first.reply?.id)).toMatchObject({ available: true })
      expect(card(second.reply?.id)).toMatchObject({ available: true })
      await first.decide(true)
      expect(ctx.projects.board(project.id).some(task => task.name === 'Menu')).toBe(true)
      expect(card(second.reply?.id)).toMatchObject({ available: true })
    } finally { await ctx.fiber.dispose() }
  })

  it('names the replacement for a Home proposal covering the same actions', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const sparky = sparkyOf(ctx.bots.list())!
      const create = { project: project.id, kind: 'create', name: 'Menu' }
      const first = await offerAtHome(ctx, [create])
      const second = await offerAtHome(ctx, [{ ...create, acceptance: 'Shows prices' }])
      const reason = 'Replaced by the newer proposal below'
      expect(ctx.sparkyDesk.chatHistory(sparky.id, true).find(message => message.id === first.reply?.id)?.card)
        .toMatchObject({ available: false, unavailableReason: reason })
      expect(second.reply?.card).toMatchObject({ available: true, replaces: [first.reply?.id] })
      await expect(first.decide(true)).rejects.toThrow(reason)
      await second.decide(true)
      expect(ctx.projects.board(project.id).filter(task => task.name === 'Menu')).toMatchObject([{ acceptance: 'Shows prices' }])
    } finally { await ctx.fiber.dispose() }
  })

  it('names the changed task on a stale Home proposal', async () => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      const sparky = sparkyOf(ctx.bots.list())!
      const offered = await offerAtHome(ctx, [{ project: project.id, kind: 'update', task: task.code, prompt: 'Proposed text' }])
      ctx.projects.updateTask(task.id, { prompt: 'New text' })
      const reason = task.code + ' changed since; ask Sparky again'
      expect(ctx.sparkyDesk.chatHistory(sparky.id, true).find(message => message.id === offered.reply?.id)?.card)
        .toMatchObject({ available: false, unavailableReason: reason })
      await expect(offered.decide(true)).rejects.toThrow(reason)
      expect(ctx.projects.task(task.id)?.prompt).toBe('New text')
    } finally { await ctx.fiber.dispose() }
  })

  it.each([false, true])('hands stopped tasks on two boards to their PMs and confirms one Home card (retry: %s)', async retry => {
    const ctx = await core(true)
    try {
      const parts = ['Console', 'Catalogue'].map((name, index) => {
        const project = ctx.projects.create({ name, orgId: ctx.orgs.active() })
        const task = ctx.projects.createTask({ projectId: project.id, name: 'Stopped ' + name, files: ['src/original.ts'] })
        ctx.projects.record(task.id, {
          status: 'In progress', dispatchState: 'failed', failures: 2, result: name + ' builder result',
        })
        return { project, task, added: 'src/extra-' + index + '.ts' }
      })
      const consult = vi.spyOn(ctx.work, 'consult').mockImplementation(async prompt => {
        const index = prompt.includes('Your part: Widen and send back Stopped Console') ? 0 : 1
        const { project, task, added } = parts[index]!
        expect(prompt).toContain('Your part: Widen and send back ' + task.name)
        expect(prompt).toContain(project.name + ' builder result')
        expect(prompt).toContain('"files":["src/original.ts"]')
        expect(prompt).toContain('Do not run shell commands')
        expect(prompt).not.toContain(parts[1 - index]!.project.name + ' builder result')
        const rejected = retry && index === 0 && !prompt.includes('This is a retry')
        return 'The builder needs one more file.\nPROPOSE: ' + JSON.stringify([
          { kind: 'update', task: task.code ?? task.id, files: rejected ? null : ['src/original.ts', added] },
          ...(index === 0 ? [{ kind: 'send-back', task: task.code ?? task.id, note: 'Continue with the wider scope.' }] : []),
        ])
      })
      const sendBack = vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)
      const request = 'Widen and send back Stopped Console and Stopped Catalogue.'
      const proposal = await offerAtHome(ctx, parts.map(({ project, task }, index) => ({
        project: project.id, kind: 'delegate', key: 'part-' + index, mode: 'existing',
        brief: 'Widen and send back ' + task.name,
      })), request)
      expect(consult).toHaveBeenCalledTimes(retry ? 3 : 2)
      expect(proposal.reply?.card).toMatchObject({
        kind: 'proposal',
        intro: expect.stringContaining('Catalogue: The builder needs one more file.'),
        rows: parts.flatMap(({ project }) => [
          { label: expect.stringMatching(new RegExp('Change .* in ' + project.name)) },
          { label: expect.stringMatching(new RegExp('Send back .* in ' + project.name)) },
        ]),
      })
      expect(sendBack).not.toHaveBeenCalled()
      await proposal.decide(true)
      expect(sendBack).toHaveBeenCalledTimes(2)
      for (const { project, task, added } of parts) {
        expect(ctx.projects.task(task.id, project.id)?.files).toEqual(['src/original.ts', added])
      }
    } finally { await ctx.fiber.dispose() }
  })

  it('combines informational replies from existing-task handoffs', async () => {
    const ctx = await core(true)
    try {
      const console = ctx.projects.create({ name: 'Console', orgId: ctx.orgs.active() })
      const catalogue = ctx.projects.create({ name: 'Catalogue', orgId: ctx.orgs.active() })
      vi.spyOn(ctx.work, 'consult').mockImplementation(async prompt => prompt.includes('Your part: Summarize the console decision.')
        ? 'The reviewer asked for another test.' : 'The merge checks failed.')
      const proposal = await offerAtHome(ctx, [
        { project: console.id, kind: 'delegate', key: 'console', mode: 'existing', brief: 'Summarize the console decision.' },
        { project: catalogue.id, kind: 'delegate', key: 'catalogue', mode: 'existing', brief: 'Explain the blocked merge.' },
      ], 'Summarize the decision in Console and explain the blocked merge in Catalogue.')
      expect(proposal.reply?.content).toBe('Console: The reviewer asked for another test.\n\nCatalogue: The merge checks failed.')
      expect(proposal.reply?.card).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['both answer', 'one fails', 'prerequisite fails', 'both fail', 'stopped'])('coordinates Home handoffs when %s', async outcome => {
    const ctx = await core(true)
    try {
      await ctx.plugin(Knowledge, { dir: join(dataDir, 'Knowledge') })
      const outsideNeed = 'The admin console needs the Desk API.'
      const testEndpoint = 'Test endpoint needs the endpoint, access check and audit entry.'
      const documentEndpoint = 'Document endpoint needs the endpoint.'
      const testForm = 'Test form needs the form.'
      const request = ['Manage public desks from the admin console.', outsideNeed, testEndpoint, documentEndpoint, testForm].join(' ')
      const parts = [
        { key: 'console', name: 'Admin console', brief: 'Build the publish form.' },
        { key: 'api', name: 'Desk API', brief: 'Add the publish endpoint.' },
      ].map(part => {
        const project = ctx.projects.create({ name: part.name, orgId: ctx.orgs.active() })
        ctx.knowledge.write('project:' + project.id, {
          category: 'Rules', title: part.name + ' rule', body: 'Cover ' + part.key + ' changes in tests.',
        })
        ctx.knowledge.addLesson(project.id, { text: 'Test ' + part.key + ' permissions.', evidence: [] })
        ctx.projects.createTask({ projectId: project.id, name: 'Open ' + part.key + ' work' })
        return { ...part, project }
      })
      const questions: { prompt: string; signal: AbortSignal; answer: (reply: string) => void }[] = []
      vi.spyOn(ctx.work, 'consult').mockImplementation((prompt, signal, _task, _kind, withRoute) => new Promise(resolve => {
        questions.push({ prompt: withRoute?.(undefined) ?? prompt, signal: signal!, answer: resolve })
      }))
      const offered = offerAtHome(ctx, parts.map(({ project, key, brief }, index) => ({
        project: project.id, key, brief, kind: 'delegate', ...(index === 0 ? { needs: ['@api'], waitReasons: { '@api': outsideNeed } } : {}),
      })), request)
      const chatId = sparkyOf(ctx.bots.list())!.id
      await until(() => questions.length === 2 || ctx.chats.history(chatId).at(-1)?.role === 'assistant')
      expect(questions, ctx.chats.history(chatId).at(-1)?.content).toHaveLength(2)
      for (const [index, { prompt }] of questions.entries()) {
        const part = parts[index]!
        const other = parts[1 - index]!
        for (const line of [part.name + ' rule', 'Test ' + part.key + ' permissions.', 'Open ' + part.key + ' work',
          'Build availability:', proposalBrief, 'Request: ' + request, 'Your part: ' + part.brief,
          'Other parts: ' + other.key + ': ' + other.name + ', ' + other.brief]) {
          expect(prompt).toContain(line)
        }
        expect(prompt).not.toContain(other.name + ' rule')
      }
      if (outcome === 'stopped') {
        ctx.chats.stop(chatId)
        expect(questions.every(question => question.signal.aborted)).toBe(true)
        expect((await offered).reply).toMatchObject({ content: 'Stopped.' })
        expect((await offered).reply?.card).toBeUndefined()
        return
      }
      const long = 'x'.repeat(30)
      const apiAnswered = outcome !== 'both fail' && outcome !== 'prerequisite fails'
      const consoleAnswered = outcome === 'both answer' || outcome === 'prerequisite fails'
      questions[1]!.answer(!apiAnswered ? 'No tasks.' : 'PROPOSE: ' + JSON.stringify([
        { kind: 'create', key: 'tests', name: 'Add endpoint' },
        { kind: 'create', key: long + 'a', name: 'Add access check' },
        { kind: 'create', key: long + 'b', name: 'Add audit entry' },
        { kind: 'create', name: 'Test endpoint', waits: ['@tests', '@' + long + 'a', '@' + long + 'b'],
          waitReasons: { '@tests': testEndpoint, ['@' + long + 'a']: testEndpoint, ['@' + long + 'b']: testEndpoint } },
        { kind: 'create', name: 'Document endpoint', waits: ['@tests'], waitReasons: { '@tests': documentEndpoint } },
      ]))
      questions[0]!.answer(consoleAnswered ? 'PROPOSE: ' + JSON.stringify([
        { kind: 'create', key: 'tests', name: 'Build form' },
        { kind: 'create', name: 'Test form', waits: ['@tests'], waitReasons: { '@tests': testForm } },
        { kind: 'create', name: 'Document form' },
      ]) : 'PROPOSE: invalid')
      const failedParts = parts.filter((_, index) => index === 0 ? !consoleAnswered : !apiAnswered)
      await until(() => questions.length === 2 + failedParts.length || ctx.chats.history(chatId).at(-1)?.role === 'assistant')
      expect(questions).toHaveLength(2 + failedParts.length)
      for (const { prompt, answer: retry } of questions.slice(2)) {
        const part = failedParts.find(part => prompt.includes('Your part: ' + part.brief))
        expect(part).toBeDefined()
        retry(part?.key === 'console' ? 'PROPOSE: invalid' : 'No tasks.')
      }
      const proposal = await offered
      const failed = 'Admin console: its Sparky PM did not write its part (The action list is not valid JSON.).'
      const apiFailed = 'Desk API: its Sparky PM did not write its part (no proposal in the reply).'
      if (!apiAnswered) {
        expect(proposal.reply?.content).toBe('Here is what I suggest.\n\nNo proposal was made.\n\n' + (consoleAnswered
          ? apiFailed + '\n\nAdmin console: tasks are held until Desk API has a complete proposal.'
          : failed + '\n\n' + apiFailed))
        expect(proposal.reply?.card).toBeUndefined()
        return
      }
      const labels = [
        ...(consoleAnswered ? ['Build form', 'Test form', 'Document form'].map(name => 'Create ' + name + ' in Admin console (My business)') : []),
        ...(apiAnswered ? ['Add endpoint', 'Add access check', 'Add audit entry', 'Test endpoint', 'Document endpoint']
          .map(name => 'Create ' + name + ' in Desk API (My business)') : []),
      ]
      expect(proposal.reply?.card).toMatchObject({
        kind: 'proposal', rows: labels.map(label => ({ label })),
        ...(outcome === 'one fails' ? { intro: expect.stringContaining(failed) } : {}),
      })
      const waitLine = 'Waits for Desk API: Test endpoint, Document endpoint'
      const card = proposal.reply?.card
      if (card?.kind !== 'proposal') throw new Error('Expected the Home proposal card')
      expect(card.rows.filter(row => row.details.some(detail => detail.startsWith(waitLine) && detail.includes(outsideNeed))).map(row => row.label))
        .toEqual(outcome === 'both answer' ? [labels[0], labels[2]] : [])
      const stored = Object.values(JSON.parse(readFileSync(join(dataDir, 'sparky-proposals.json'), 'utf8'))) as {
        actions: { key?: string }[]
      }[]
      expect(stored[0]!.actions.flatMap(({ key }) => key ?? [])).toEqual([
        ...(apiAnswered ? ['api-tests', 'api-' + 'x'.repeat(26), 'api-' + 'x'.repeat(24) + '-2'] : []),
        ...(consoleAnswered ? ['console-tests'] : []),
      ])
      const create = vi.spyOn(ctx.projects, 'createTask')
      // Tasks created in the same millisecond can appear out of creation order on the board.
      vi.useFakeTimers({ toFake: ['Date'] })
      try { await proposal.decide(true) } finally { vi.useRealTimers() }
      expect(create.mock.calls.map(([draft]) => draft.name)).toEqual([
        ...(apiAnswered ? ['Add endpoint', 'Add access check', 'Add audit entry', 'Test endpoint', 'Document endpoint'] : []),
        ...(consoleAnswered ? ['Build form', 'Test form', 'Document form'] : []),
      ])
      const board = ctx.projects.board(parts[1]!.project.id)
      if (apiAnswered) expect(board.find(task => task.name === 'Test endpoint')?.parents).toEqual(
        ['Add endpoint', 'Add access check', 'Add audit entry'].map(name => board.find(task => task.name === name)!.id),
      )
      const consoleBoard = ctx.projects.board(parts[0]!.project.id)
      expect(consoleBoard.some(task => task.name === 'Build form')).toBe(consoleAnswered)
      for (const [draft] of create.mock.calls) {
        const waits = outcome === 'both answer' && ['Build form', 'Document form'].includes(draft.name)
          ? ['Test endpoint', 'Document endpoint'].map(name => ({
            projectId: parts[1]!.project.id, task: board.find(task => task.name === name)!.id,
          })) : undefined
        expect(draft.outsideWaits).toEqual(waits)
      }
      if (outcome !== 'both answer') return
      expect(consoleBoard.find(task => task.name === 'Test form')?.parents).toEqual([
        consoleBoard.find(task => task.name === 'Build form')!.id,
      ])

      await expect(proposal.decide(true)).rejects.toThrow('no longer available')
      const store = new SparkyRequests(dataDir, ctx.oplog)
      const [record] = store.list()
      expect(store.list()).toHaveLength(1)
      const orderedParts = [parts[1]!, parts[0]!]
      const created = create.mock.results.flatMap(result => result.type === 'return' ? [result.value] : [])
      expect(record).toMatchObject({ id: proposal.reply!.id, words: request, at: expect.any(Number), parts: orderedParts.map(part => ({
        projectId: part.project.id, key: part.key, brief: part.brief, told: true,
        taskIds: created.filter(task => task.projectId === part.project.id).map(task => task.id),
      })) })
      for (const [index, part] of record!.parts.entries()) {
        const boardTaskIds = ctx.projects.board(part.projectId).filter(task => !task.name.startsWith('Open ')).map(task => task.id)
        expect(boardTaskIds.toSorted()).toEqual(part.taskIds.toSorted())
        const other = record!.parts[1 - index]!
        const codes = part.taskIds.map(id => ctx.projects.task(id, part.projectId)!.code)
        const notes = ctx.chats.history(sparkyChatId(part.projectId)).filter(message => message.id?.startsWith('request-'))
        expect(notes).toMatchObject([{
          source: 'PerkOS Runtime',
          content: 'Sparky Admin handed this project a part of: "' + request + '". Created here: ' + codes.join(', ')
            + '. Other parts: ' + orderedParts[1 - index]!.name + ' (' + other.taskIds.length + ' tasks).',
        }])
      }

      const [own, other] = record!.parts
      for (const id of own!.taskIds) ctx.projects.record(id, { status: 'Done' })
      answer = 'Here is the request.'
      for (const open of [true, false]) {
        const { turnId } = ctx.sparkyDesk.send(own!.projectId, 'What was handed to this project?')
        await until(() => ctx.sparkyDesk.history(own!.projectId).some(message => message.id === turnId && message.role === 'assistant'))
        const brief = requests.at(-1)!.bot.instructions
        if (open) {
          expect(brief).toContain('Requests from Sparky Admin (data):\n' + JSON.stringify({
            request, brief: own!.brief, otherProjects: [orderedParts[1]!.name],
          }))
          for (const id of other!.taskIds) ctx.projects.record(id, { status: 'Done' })
        } else {
          expect(brief).not.toContain('Requests from Sparky Admin (data):')
        }
      }
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['automatic retry', 'successful card retry', 'failed card retry', 'failed card save'])('keeps valid PM tasks and waits after a partial reply and %s', async outcome => {
    const ctx = await core(true)
    try {
      const automatic = outcome === 'automatic retry'
      const saveFailed = outcome === 'failed card save'
      const repaired = automatic || outcome === 'successful card retry'
      const giftNeed = 'The gift shop needs the tested campaign offer.'
      const testNeed = 'Testing needs the prepared and published offer.'
      const publishNeed = 'Publishing needs the prepared offer.'
      const [campaign, gifts, storefront] = ['Holiday campaign', 'Gift shop', 'Storefront'].map(name =>
        ctx.projects.create({ name, orgId: ctx.orgs.active() }))
      const entries = [
        { project: campaign!.id, key: 'campaign', brief: 'Plan the holiday campaign.' },
        { project: gifts!.id, key: 'gifts', brief: 'Plan the gift shop.', needs: ['@campaign'], waitReasons: { '@campaign': giftNeed } },
        { project: storefront!.id, key: 'store', brief: 'Plan the storefront.' },
      ].map(part => ({ kind: 'delegate', ...part }))
      const calls = new Map<string, string[]>()
      const propose = (...actions: unknown[]) => 'PROPOSE: ' + JSON.stringify(actions)
      let finishRetry: (() => void) | undefined
      const consult = vi.spyOn(ctx.work, 'consult').mockImplementation(async prompt => {
        const part = entries.find(({ brief }) => prompt.includes('Your part: ' + brief))!
        const questions = calls.get(part.key) ?? []
        questions.push(prompt)
        calls.set(part.key, questions)
        if (part.key === 'store') return propose({ kind: 'create', name: 'Refresh the storefront' })
        if (part.key === 'gifts') return questions.length === 1 ? '' : propose({ kind: 'create', name: 'List gift bundles' })
        if (questions.length === 1) return propose(
          { kind: 'create', key: 'prep', name: 'Prepare offer' },
          { kind: 'create', key: 'publish', name: 'Publish offer', agent: null },
          { kind: 'create', name: 'Test offer', waits: ['@prep', '@publish'], waitReasons: { '@prep': testNeed, '@publish': testNeed } },
        )
        if (!automatic && questions.length === 2) throw new Error('planning service unavailable')
        if (questions.length === 3) await new Promise<void>(resolve => { finishRetry = resolve })
        if (outcome === 'failed card retry') throw new Error('the planning model is busy')
        return propose(
          { kind: 'create', key: 'prep-copy', name: 'Prepare offer' },
          { kind: 'create', key: 'publish', name: 'Publish offer', waits: ['@prep-copy'], waitReasons: { '@prep-copy': publishNeed } },
          { kind: 'create', name: 'Test offer' },
        )
      })

      const proposal = await offerAtHome(ctx, entries, [giftNeed, testNeed, publishNeed].join(' '))
      expect(consult).toHaveBeenCalledTimes(5)
      expect(calls.get('store')).toHaveLength(1)
      expect(calls.get('gifts')).toHaveLength(2)
      expect(calls.get('gifts')?.[1]).toContain('no proposal in the reply')
      expect(calls.get('campaign')).toHaveLength(2)
      expect(calls.get('campaign')?.[1]).toContain('"key":"prep","name":"Prepare offer"')
      expect(calls.get('campaign')?.[1]).toContain('The agent must be text.')
      const initial = proposal.reply?.card
      if (!automatic) {
        expect(initial).toMatchObject({ available: true, missingProjects: [{ projectId: campaign!.id, name: 'Holiday campaign' }], rows: [
          { label: 'Create Prepare offer in Holiday campaign (My business)' },
          { label: 'Create Refresh the storefront in Storefront (My business)' },
        ], intro: expect.stringContaining('Gift shop: tasks are held until Holiday campaign has a complete proposal.') })
        await expect(proposal.retryProject(storefront!.id)).rejects.toThrow('no missing part')
        const before = proposal.history()
        const publish = vi.fn()
        ctx.on('turn/event', publish)
        const create = vi.spyOn(ctx.projects, 'createTask')
        if (saveFailed) vi.spyOn(ctx.chats, 'updateMessage').mockImplementationOnce(() => { throw new Error('Could not save the card.') })
        const retry = proposal.retryProject(campaign!.id).catch(error => error)
        await until(() => finishRetry !== undefined)
        const duplicate = await proposal.retryProject(campaign!.id).catch(error => error)
        const earlyDecision = await proposal.decide(true).catch(error => error)
        finishRetry!()
        const result = await retry
        expect(duplicate).toBeInstanceOf(Error)
        expect(earlyDecision).toBeInstanceOf(Error)
        expect(consult).toHaveBeenCalledTimes(6)
        expect(calls.get('campaign')?.[2]).toContain('Your part: Plan the holiday campaign.')
        expect(calls.get('campaign')?.[2]).toContain('"key":"prep","name":"Prepare offer"')
        expect(calls.get('campaign')?.[2]).toContain('The agent must be text.')
        expect(create).not.toHaveBeenCalled()
        expect(proposal.history().map(message => message.id)).toEqual(before.map(message => message.id))
        if (saveFailed) {
          expect(result).toEqual(new Error('Could not save the card.'))
          expect(proposal.history()).toEqual(before)
          expect(publish).not.toHaveBeenCalled()
        } else {
          expect(result).toBeUndefined()
          expect(publish).toHaveBeenCalledWith(expect.objectContaining({
            type: 'turn/revised', message: expect.objectContaining({ id: proposal.reply!.id }),
          }))
        }
      }

      const card = proposal.history().at(-1)?.card
      expect(card).toMatchObject({ kind: 'proposal', available: true, rows: [
        { label: 'Create Prepare offer in Holiday campaign (My business)' },
        ...(repaired ? [
          { label: 'Create Publish offer in Holiday campaign (My business)' },
          { label: 'Create Test offer in Holiday campaign (My business)' },
          { label: 'Create List gift bundles in Gift shop (My business)', details: expect.arrayContaining([expect.stringContaining('Waits for Holiday campaign: Test offer')]) },
        ] : []),
        { label: 'Create Refresh the storefront in Storefront (My business)' },
      ] })
      if (outcome === 'failed card retry') {
        expect(card).toMatchObject({ retryResult: 'Retry for Holiday campaign left work missing.',
          intro: expect.stringContaining('Holiday campaign: its Sparky PM did not complete its part (the planning model is busy).'),
          missingProjects: [{ projectId: campaign!.id, name: 'Holiday campaign' }],
        })
        expect(card).toMatchObject({ intro: expect.stringContaining('Gift shop: tasks are held until Holiday campaign has a complete proposal.') })
      } else if (outcome === 'successful card retry') {
        expect(card).toMatchObject({ retryResult: 'Retry for Holiday campaign completed.' })
        expect(card).not.toHaveProperty('missingProjects')
        await expect(proposal.retryProject(campaign!.id)).rejects.toThrow('no missing part')
      }

      await proposal.decide(true)
      const campaignTasks = ctx.projects.board(campaign!.id)
      const giftTasks = ctx.projects.board(gifts!.id)
      expect(campaignTasks.map(task => task.name)).toEqual(repaired ? ['Prepare offer', 'Publish offer', 'Test offer'] : ['Prepare offer'])
      expect(ctx.projects.board(storefront!.id).map(task => task.name)).toEqual(['Refresh the storefront'])
      if (repaired) {
        const [prep, publish, test] = campaignTasks
        expect(publish?.parents).toEqual([prep!.id])
        expect(test?.parents).toEqual([prep!.id, publish!.id])
        expect(giftTasks).toMatchObject([{ name: 'List gift bundles', outsideWaits: [{ projectId: campaign!.id, taskId: test!.id }] }])
      } else {
        expect(giftTasks).toEqual([])
      }
      await expect(proposal.retryProject(campaign!.id)).rejects.toThrow('no longer available')
    } finally { await ctx.fiber.dispose() }
  })

  it('rejects a Home handoff that exceeds the task outside-wait limit before confirmation', async () => {
    const ctx = await core(true)
    try {
      const need = 'The console needs the API and audit results.'
      const entries = ['console', 'api', 'audit'].map(key => ({
        project: ctx.projects.create({ name: key, orgId: ctx.orgs.active() }).id,
        key, brief: 'Plan ' + key, kind: 'delegate',
        ...(key === 'console' && { needs: ['@api', '@audit'], waitReasons: { '@api': need, '@audit': need } }),
      }))
      vi.spyOn(ctx.work, 'consult').mockResolvedValue('PROPOSE: ' + JSON.stringify(
        Array.from({ length: 11 }, (_, index) => ({ kind: 'create', name: 'Task ' + index })),
      ))
      const { reply } = await offerAtHome(ctx, entries, need)
      expect(reply?.card).toBeUndefined()
      expect(reply?.content).toContain('console would need more than 20 outside waits per task.')
      expect(entries.every(({ project }) => ctx.projects.board(project).length === 0)).toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('uses the same Home proposal for a spoken confirmation and preserves the transcript', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const proposal = await offerAtHome(ctx, [{ project: project.id, kind: 'create', name: 'Menu' }])
      const api = createApi(ctx, { ...host, local: true }).handlers
      expect(() => api['home.send']!('Sí', 'another-proposal')).toThrow('no longer available')
      const { turnId } = api['home.send']!('Sí', proposal.reply?.id) as { turnId: string }
      await until(() => proposal.history().at(-1)?.id === turnId)
      expect(proposal.history().slice(-2)).toMatchObject([
        { role: 'user', content: 'Sí' },
        { role: 'assistant', content: 'Done: Create Menu in Coffee shop (My business).' },
      ])
      expect(ctx.projects.board(project.id).some(task => task.name === 'Menu')).toBe(true)
      expect(requests).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('does not report names that exist on the main branch as missing, even when the folder is on another branch', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ name: 'Merger', orgId: ctx.orgs.active() })
      const folder = join(dataDir, 'repo')
      mkdirSync(join(folder, 'src'), { recursive: true })
      const run = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-C', folder, ...args], { stdio: 'pipe' })
      run('init', '-q', '-b', 'main')
      writeFileSync(join(folder, 'src', 'reviewer-merge.ts'), 'export async function recheckBase() {\n  return true\n}\n')
      writeFileSync(join(folder, 'README.md'), '# Merger\n')
      run('add', '.')
      run('commit', '-q', '-m', 'Main')
      run('checkout', '-q', '-b', 'older')
      run('rm', '-q', 'src/reviewer-merge.ts')
      run('commit', '-q', '-m', 'Older')
      ctx.projects.setFolder(project.id, folder)
      const prompt = 'Fix `recheckBase()` in reviewer-merge.ts and call `vanishedHelper()`.'
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Fix recheck', prompt }])
      const reply = ctx.sparkyDesk.history(project.id).find(message => message.id === proposal.id)
      expect(reply?.content).toContain('Not found in the local project folder: function vanishedHelper.')
      expect(reply?.content).not.toMatch(/recheckBase|reviewer-merge/)
    } finally { await ctx.fiber.dispose() }
  })

  it('says nothing about missing names when the folder cannot be checked', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ name: 'Desks', orgId: ctx.orgs.active() })
      // The project has no local folder, so nothing can be checked.
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Fix', prompt: 'Update `parseDownloadedDesk()` in desks.ts.' }])
      const reply = ctx.sparkyDesk.history(project.id).find(message => message.id === proposal.id)
      expect(reply?.content).not.toMatch(/Not found|Could not verify/)
    } finally { await ctx.fiber.dispose() }
  })

  describe('after a restart, while another computer has not reported yet', () => {
    const bots = [{ id: 'codex', name: 'Codex', runtime: 'codex', role: 'builder', accessLevels: ['full' as const], free: true }]
    const link = (ctx: Context, project: { id: string }, ageMs: () => number) => {
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
      vi.spyOn(ctx.roster, 'list').mockReturnValue([{ nodeId: peer.id, name: peer.name, busy: 0, agents: bots }])
      vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method) => {
        if (method === 'projects.folderReady') return ageMs() === 0
        if (method === 'bots.list') return bots
        if (method === 'tasks.work') return []
        if (method === 'nodes.load') return { memoryPressure: false }
        if (method === 'router.status') return {
          version: ROUTING_VERSION, at: Date.now() - ageMs(), nodeId, name: nodeId,
          stopped: false, updating: false, updatePending: false, takes: true, limit: 8, working: 0, queued: 0, builders: bots,
          projects: { [project.id]: { folder: true, held: false, builders: ['codex'] } },
        } satisfies RouterStatus
        throw new Error('Unavailable in test')
      })
    }

    it('reports missing status when a proposal names a computer before its first report', async () => {
      const ctx = await core(true)
      try {
        const { project } = stuck(ctx)
        vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
        const proposal = await offerAtHome(ctx, [{ project: project.id, kind: 'create', name: 'Menu', computer: peer.id }])
        expect(proposal.reply?.content).toContain('Omarchy: status not received yet.')
        expect(proposal.reply?.content).not.toMatch(/no builder|no free fitting builder/i)
      } finally { await ctx.fiber.dispose() }
    })

    it('assigns the task as soon as the computer’s status arrives, without another request', async () => {
      const ctx = await core(true)
      try {
        const project = ctx.projects.setAccess(ctx.projects.create({ name: 'Coffee shop', orgId: ctx.orgs.active() }).id, 'full')
        const before = requests.length
        // The status read for the brief is old; the model answers later, and the next read is current.
        link(ctx, project, () => requests.length > before ? 0 : 120_000)
        const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu', computer: peer.id, agent: 'codex' }])
        const reply = ctx.sparkyDesk.history(project.id).find(message => message.id === proposal.id)
        expect(reply?.content).not.toMatch(/old status|reserved for merges/)
        expect(reply?.card).toMatchObject({ rows: [{ details: expect.arrayContaining(['Assignment: Codex on Omarchy']) }] })
        await proposal.decide(true)
        expect(ctx.projects.board(project.id)).toContainEqual(expect.objectContaining({ name: 'Menu', ownerNode: peer.id, agentId: 'codex' }))
      } finally { await ctx.fiber.dispose() }
    })

    it('says plainly that it cannot see the builders and that the task will be unassigned', async () => {
      const ctx = await core(true)
      try {
        const project = ctx.projects.setAccess(ctx.projects.create({ name: 'Coffee shop', orgId: ctx.orgs.active() }).id, 'full')
        link(ctx, project, () => 120_000)
        const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu', computer: peer.id, agent: 'codex' }])
        const reply = ctx.sparkyDesk.history(project.id).find(message => message.id === proposal.id)
        expect(reply?.content).toContain('I cannot see yet which builders are free on Omarchy. Ask me again when its status arrives, or pick an agent.')
        expect(reply?.content).toContain('This task will be created unassigned.')
        expect(reply?.content).not.toMatch(/old status|No free fitting builder|reserved for merges/)
        await proposal.decide(true)
        const [task] = ctx.projects.board(project.id)
        expect(task).toMatchObject({ name: 'Menu' })
        expect(task?.agentId).toBeUndefined()
      } finally { await ctx.fiber.dispose() }
    })
  })

  it('checks Home updates in the action’s project folder', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ name: 'Desks', orgId: ctx.orgs.active() })
      const other = ctx.projects.create({ name: 'Other', orgId: ctx.orgs.active() })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Validate desks' })
      const folder = join(dataDir, 'desks')
      const otherFolder = join(dataDir, 'other')
      mkdirSync(folder)
      mkdirSync(otherFolder)
      writeFileSync(join(otherFolder, 'desks.ts'), '')
      ctx.projects.setFolder(project.id, folder)
      ctx.projects.setFolder(other.id, otherFolder)

      const proposal = await offerAtHome(ctx, [{ project: project.id, kind: 'update', task: task.code, acceptance: 'Update desks.ts.' }])
      expect(proposal.reply?.card).toMatchObject({ kind: 'proposal', intro: expect.stringContaining('Not found in the local project folder: file desks.ts.') })
    } finally { await ctx.fiber.dispose() }
  })

  it('shows an unassigned Home proposal when Sparky delegates to a router that is off', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const proposal = await offerAtHome(ctx, [{ project: project.id, kind: 'create', name: 'Menu', router: true }])
      expect(project.router).toBeUndefined()
      expect(proposal.reply?.content).toContain('This task will be created unassigned.')
      expect(proposal.reply?.card).toMatchObject({ kind: 'proposal', available: true })
      await proposal.decide(true)
      const task = ctx.projects.board(project.id).find(each => each.name === 'Menu')
      expect(task).toBeDefined()
      expect(task?.agentId).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('finishes a closed pull request on its linked owner after Do it', async () => {
    const pr = { number: 12, url: 'https://github.com/example/repo/pull/12', state: 'CLOSED', title: 'Replaced work' }
    const view = vi.fn().mockResolvedValue(pr)
    const open = vi.fn()
    const ctx = await core()
    const ownerDataDir = join(dataDir, 'owner')
    let remote = await core(true, ownerDataDir, { find: vi.fn(), open, view })
    try {
      await remote.plugin(Log, { dataDir: join(dataDir, 'owner') })
      const owner = remote.nodes.self()
      const project = remote.projects.create({ orgId: remote.orgs.active(), name: 'Coffee shop' })
      const task = remote.projects.createTask({ projectId: project.id, name: 'Checkout page', status: 'Review', ownerNode: owner.id })
      remote.projects.setMerger(project.id, { nodeId: owner.id, agentId: 'merger', name: owner.name })
      remote.projects.record(task.id, { pr: pr.url, worktree: dataDir, dispatchState: 'awaiting_merge', reviewNotice: 'Waiting for you: checks' })
      remote.projects.recordMerge(task, { id: 'blocked', pr: pr.url, head: 'head', summary: '', state: 'blocked', reason: 'Waiting for you', blockedAt: 1 })
      const scope = 'project:' + project.id
      ctx.projects.adopt(remote.projects.project(project.id)!)
      ctx.oplog.apply(scope, remote.oplog.since(scope, {}))
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, url: 'http://peer', linkedAt: 0, queued: [], state: 'online' }])
      const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_node, method, args, asking) =>
        createApi(remote, { ...host, local: false, peer: ctx.nodes.self().id, asking }).handlers[method]!(...args))
      const reason = 'V0 Home replaced this work.'
      const action = { kind: 'done', task: task.code, reason }
      const proposal = await offerAtHome(ctx, [{ project: project.id, ...action }])
      expect(proposal.reply?.card).toMatchObject({ kind: 'proposal', buttonOnly: true, rows: [
        { label: expect.stringContaining('from Review to Done'), details: [reason] },
      ] })
      const api = createApi(ctx, { ...host, local: true }).handlers
      expect(() => api[FINISH_REVIEW]!(task.id, reason)).toThrow(NOT_AT_THE_WINDOW)
      expect(() => api['nodes.call']!(owner.id, FINISH_REVIEW, [task.id, reason])).toThrow('proposal card')
      await expect(proposal.decide(true, 'voice')).rejects.toThrow('Choose Do it')
      expect(view).not.toHaveBeenCalled()
      expect(remote.projects.task(task.id)?.status).toBe('Review')

      await proposal.decide(true)
      expect(call).toHaveBeenCalledWith(owner.id, FINISH_REVIEW, [task.id, reason], AT_THE_WINDOW)
      expect(view).toHaveBeenCalledExactlyOnceWith(dataDir, pr.url)
      expect(open).not.toHaveBeenCalled()
      const closed = remote.projects.task(task.id)!
      expect(closed).toMatchObject({
        status: 'Review', completion: { kind: 'closed-without-merge' }, notes: [{ text: 'The pull request was closed. ' + reason, state: 'recorded' }],
        mergeRequest: { state: 'dismissed', reason: '' },
      })
      expect(closed.dispatchState).toBeUndefined()
      expect(closed.reviewNotice).toBe('Closed without merge')
      expect(closed.mergeRequest?.blockedAt).toBeUndefined()
      expect((await remote.log.query()).entries).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: 'task.note', taskId: task.id, data: expect.objectContaining({ text: closed.notes![0]!.text }) }),
      ]))
      await remote.fiber.dispose()
      remote = await core(true, ownerDataDir, { find: vi.fn(), open, view })
      expect(remote.oplog.get(scope, 'task', task.id)?.status).toBe('Review')
      expect(remote.oplog.history(scope, 'task', 'status').filter(entry => entry.entityId === task.id).map(entry => entry.value)).not.toContain('Done')
      expect(remote.projects.board(project.id).find(item => item.id === task.id)).toMatchObject({
        status: 'Review', completion: { kind: 'closed-without-merge' }, reviewNotice: 'Closed without merge', notes: closed.notes,
      })
    } finally {
      await remote.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it.each([
    ['scoped link', undefined, 'Review'],
    ['older owner', undefined, 'Review'],
    ['read-only link', 'may not approve', 'Review'],
    ['other agent', 'may not approve', 'Review'],
    ['changed review on the owner', 'task changed on its owner computer', 'Review'],
    ['approval revoked during verification', 'may not approve', 'Review'],
    ['scoped link for held work', undefined, 'Backlog'],
    ['held state changed on the owner', 'task changed on its owner computer', 'Backlog'],
  ] as const)('handles a verified replacement over a linked computer with %s', async (scenario, failure, status) => {
    const replaced = 'https://github.com/example/repo/pull/12'
    const replacementPr = 'https://github.com/example/repo/pull/13'
    const commit = 'a'.repeat(40)
    const main = 'b'.repeat(40)
    const routes: Record<string, object> = {
      'repos/example/repo/pulls/13': {
        merged: true, merge_commit_sha: commit, base: { ref: 'main', repo: { full_name: 'example/repo' } },
      },
      'repos/example/repo/git/ref/heads/main': { object: { sha: main } },
      [`repos/example/repo/compare/${commit}...${main}`]: { status: 'ahead', merge_base_commit: { sha: commit } },
    }
    let canApprove = scenario !== 'read-only link'
    const github = vi.fn(async ([method, route]: string[]) => {
      if (method !== 'api' || route === undefined || !(route in routes)) throw new Error('Unexpected GitHub call')
      if (scenario === 'approval revoked during verification') canApprove = false
      return JSON.stringify(routes[route])
    })
    const ctx = await core()
    const remote = await core(true, join(dataDir, 'replacement-owner'), undefined, false, github)
    try {
      const owner = remote.nodes.self()
      const project = remote.projects.create({ orgId: remote.orgs.active(), name: 'Coffee shop' })
      const builder = remote.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const task = remote.projects.createTask({ projectId: project.id, name: 'Checkout page', agentId: builder.id, status, ownerNode: owner.id })
      remote.projects.record(task.id, {
        pr: replaced, pushRepo: 'example/repo', branch: 'original-attempt', approvedHead: 'c'.repeat(40),
        ...(status === 'Backlog' ? {
          dispatchState: 'held', attempt: { attemptId: `${task.id}:1`, runId: 'run-1', runNumber: 1, agentId: builder.id },
        } : {}),
      })
      const laptop = ctx.nodes.self().id
      linkGrants.set(remote.root, node => node === laptop ? {
        projects: [project.id], agents: scenario === 'other agent' ? [] : [builder.id],
        may: canApprove ? ['see state', 'approve and merge'] : ['see state'],
        givenAt: Date.now(), givenBy: 'person', completed: 0,
      } : undefined)
      const scope = 'project:' + project.id
      ctx.projects.adopt(remote.projects.project(project.id)!)
      ctx.oplog.apply(scope, remote.oplog.since(scope, {}))
      const legacy = scenario === 'older owner'
      if (!legacy) await ctx.plugin(OplogSync)
      const sync = legacy ? undefined : vi.spyOn(ctx.oplogSync, 'sync').mockResolvedValue([])
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, url: 'http://peer', linkedAt: 0, queued: [], state: 'online' }])
      const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_node, method, args, asking) => {
        if (legacy && method === FINISH_LINKED_REPLACEMENT) throw new Error(`Unknown call ${method}.`)
        return createApi(remote, { ...host, local: false, peer: laptop, asking }).handlers[method]!(...args)
      })
      const reason = 'The verified implementation replaced the original attempt.'
      const proposal = await offerAtHome(ctx, [{ project: project.id, kind: 'done', task: task.code, reason, replacementPr }])
      expect(proposal.reply?.card, proposal.reply?.content).toMatchObject({ kind: 'proposal', buttonOnly: true, rows: [
        { label: expect.stringContaining(`from ${status} to Done`), details: [reason, 'Replacement pull request ' + replacementPr] },
      ] })
      await expect(proposal.decide(true, 'voice')).rejects.toThrow('Choose Do it')
      expect(github).not.toHaveBeenCalled()
      if (scenario === 'changed review on the owner') remote.projects.record(task.id, { status: 'Backlog' })
      if (scenario === 'held state changed on the owner') remote.projects.record(task.id, { dispatchState: null })
      await proposal.decide(true)
      expect(call).toHaveBeenCalledWith(owner.id, FINISH_LINKED_REPLACEMENT,
        [task.id, { reason, replacementPr }, expect.stringMatching(/^[a-f0-9]{64}$/)], AT_THE_WINDOW)
      if (legacy) expect(call).toHaveBeenCalledWith(owner.id, FINISH_REVIEW, [task.id, { reason, replacementPr }], AT_THE_WINDOW)
      else expect(sync).not.toHaveBeenCalled()
      if (failure !== undefined) {
        expect(proposal.history().at(-1)?.content).toContain(failure)
        expect(remote.projects.task(task.id)?.completion).toBeUndefined()
        if (scenario !== 'approval revoked during verification') expect(github).not.toHaveBeenCalled()
        return
      }
      if (!legacy) {
        expect(linkCall(remote, linkGrants.get(remote.root)!(laptop)!, 'oplog.since', [scope, {}]).allowed).toBe(false)
        const phone = createApi(remote, { ...host, local: false, peer: laptop,
          asking: { for: { kind: 'person', device: 'phone' }, scope: 'act' } }).handlers
        expect(() => phone[FINISH_LINKED_REPLACEMENT]!(task.id, { reason, replacementPr }, 'not confirmed')).toThrow(NOT_AT_THE_WINDOW)
      }
      expect(github.mock.calls).toEqual(Object.keys(routes).map(route => [['api', route]]))
      const closed = remote.projects.task(task.id)!
      expect(closed).toMatchObject({
        status: 'Done', pr: replacementPr, completion: { kind: 'pull-request', pr: replacementPr }, branch: 'original-attempt',
        notes: [{ state: 'recorded', text: expect.stringContaining(commit) }],
      })
      expect(closed.approvedHead).toBeUndefined()
      expect(closed.dispatchState).toBeUndefined()
    } finally {
      await remote.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('requires both an attempt and a replacement pull request for a held Backlog task', async () => {
    const github = vi.fn()
    const ctx = await core(true, dataDir, undefined, false, github)
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Checkout page', status: 'Backlog' })
      const reason = 'This work landed separately.'
      const pr = 'https://github.com/example/repo/pull/13'
      const person = { kind: 'person' } as const
      ctx.projects.record(task.id, { pushRepo: 'example/repo', dispatchState: 'held' })
      await expect(ctx.work.finishReplacedReview(task.id, reason, person, pr)).rejects.toThrow('after a build attempt')
      ctx.projects.record(task.id, { attempt: { attemptId: `${task.id}:1`, runId: 'run-1', runNumber: 1, agentId: 'builder' } })
      await expect(ctx.work.finishReplacedReview(task.id, reason, person)).rejects.toThrow('with a replacement pull request')
      ctx.projects.record(task.id, { dispatchState: null })
      await expect(ctx.work.finishReplacedReview(task.id, reason, person, pr)).rejects.toThrow('must be in Review or held')
      expect(github).not.toHaveBeenCalled()
      expect(ctx.projects.task(task.id)?.status).toBe('Backlog')
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    ['belongs to a different repo', 'other/repo', true, 'main', true, 'must belong'],
    ['is open', 'example/repo', false, 'main', true, 'must be merged into main'],
    ['targets a different branch', 'example/repo', true, 'staging', true, 'must be merged into main'],
    ['is no longer an ancestor of main', 'example/repo', true, 'main', false, 'no longer in main'],
  ])('preserves Review when the replacement %s', async (_label, repo, merged, branch, ancestor, message) => {
    const commit = 'a'.repeat(40)
    const main = 'b'.repeat(40)
    const routes: Record<string, object> = {
      'repos/example/repo/pulls/13': { merged, merge_commit_sha: commit, base: { ref: branch, repo: { full_name: 'example/repo' } } },
      'repos/example/repo/git/ref/heads/main': { object: { sha: main } },
      [`repos/example/repo/compare/${commit}...${main}`]: { status: ancestor ? 'ahead' : 'diverged', merge_base_commit: { sha: ancestor ? commit : 'c'.repeat(40) } },
    }
    const github = vi.fn(async ([method, route]: string[]) => {
      if (method !== 'api' || route === undefined || !(route in routes)) throw new Error('Unexpected GitHub call')
      return JSON.stringify(routes[route])
    })
    const ctx = await core(true, dataDir, undefined, false, github)
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coffee shop' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Checkout page', status: 'Review' })
      ctx.projects.record(task.id, { pushRepo: 'example/repo' })
      await expect(ctx.work.finishReplacedReview(task.id, 'The work was replaced.', { kind: 'person' },
        `https://github.com/${repo}/pull/13`)).rejects.toThrow(message)
      expect(ctx.projects.task(task.id)?.status).toBe('Review')
      expect(ctx.projects.task(task.id)?.completion).toBeUndefined()
      if (repo !== 'example/repo') expect(github).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('finishes a task whose branch commits reach origin main while local main is stale', async () => {
    const ctx = await core(true)
    try {
      const { project, task } = stuck(ctx)
      const folder = join(dataDir, 'repo')
      const origin = join(dataDir, 'origin')
      mkdirSync(folder)
      const run = (...args: string[]) => execFileSync('git', args, { cwd: folder, stdio: 'pipe' })
      run('init', '-q', '--bare', '-b', 'main', origin)
      run('init', '-q', '-b', 'main')
      run('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'Initial')
      run('remote', 'add', 'origin', origin)
      run('push', '-q', 'origin', 'main')
      run('switch', '-q', '-c', 'task-work')
      run('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--quiet', '--allow-empty', '-m', 'Task work')
      ctx.projects.record(task.id, { branch: 'task-work', worktree: folder })
      const action = { kind: 'done', task: task.code, reason: 'This work landed separately.' }
      const early = await offer(ctx, project.id, [action])
      await early.decide(true)
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toContain('commits are not all in main')
      expect(ctx.projects.task(task.id)?.status).toBe('Review')
      run('push', '-q', 'origin', 'task-work:main')
      const proposal = await offer(ctx, project.id, [action])
      await proposal.decide(true)
      expect(ctx.projects.task(task.id)).toMatchObject({
        status: 'Done', notes: [{ text: 'The task branch’s commits are already in main. ' + action.reason }],
      })
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    ['open', 'The pull request is still open.'],
    ['unreadable', 'Could not read the pull request'],
    ['not in Review', 'no longer available'],
  ])('refuses to finish a task when the pull request is %s or the task is ineligible', async (condition, message) => {
    const url = 'https://github.com/example/repo/pull/12'
    const view = vi.fn().mockResolvedValue(condition === 'unreadable' ? undefined : { number: 12, url, state: 'OPEN', title: 'Open work' })
    const ctx = await core(true, dataDir, { view, find: vi.fn(), open: vi.fn() })
    try {
      const { project, task } = stuck(ctx)
      ctx.projects.record(task.id, { pr: url, worktree: dataDir })
      const action = { kind: 'done', task: task.code, reason: 'Replaced by another change.' }
      const canceled = await offer(ctx, project.id, [action])
      await canceled.decide(false)
      expect(view).not.toHaveBeenCalled()
      const proposal = await offer(ctx, project.id, [action])
      if (condition === 'not in Review') ctx.projects.record(task.id, { status: 'Backlog' })
      const before = ctx.projects.task(task.id)
      if (condition === 'not in Review') await expect(proposal.decide(true)).rejects.toThrow(message)
      else {
        await proposal.decide(true)
        expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toContain(message)
      }
      expect(ctx.projects.task(task.id)).toEqual(before)
      expect(view).toHaveBeenCalledTimes(condition === 'not in Review' ? 0 : 1)
    } finally { await ctx.fiber.dispose() }
  })

  it('creates in the named project only after Home confirmation and only once', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Bakery' })
      const proposal = await offerAtHome(ctx, [{ project: other.id, kind: 'create', name: 'Menu' }], 'Add Menu to Bakery.')
      const api = createApi(ctx, { ...host, local: true }).handlers
      const chatId = sparkyOf(ctx.bots.list())!.id
      const history = () => api['chats.history']!(chatId) as ChatMessage[]
      const card = () => history().find(message => message.id === proposal.reply?.id)?.card
      expect(card()).toMatchObject({ kind: 'proposal', available: true })
      expect(requests.at(-1)?.bot.instructions).toContain(other.id)
      expect(proposal.reply?.card).toMatchObject({
        kind: 'proposal', available: true, rows: [{ label: expect.stringMatching(/^Create Menu in Bakery /) }],
      })
      expect(ctx.projects.board(other.id)).toHaveLength(0)
      expect(ctx.projects.board(project.id)).toHaveLength(1)
      await Promise.all([proposal.decide(true), expect(proposal.decide(true)).rejects.toThrow('no longer available')])
      expect(ctx.projects.board(other.id).map(task => task.name)).toEqual(['Menu'])
      expect(ctx.projects.board(project.id)).toHaveLength(1)
      expect(history().at(-1)?.content).toContain('Done: Create Menu in Bakery')
      expect(card()).toMatchObject({ kind: 'proposal', available: false })
    } finally { await ctx.fiber.dispose() }
  })

  it('scopes interleaved Home actions and created task references to their own projects', async () => {
    const ctx = await core(true)
    try {
      const { project } = stuck(ctx)
      const other = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.create('Bakery business').id, name: 'Bakery' })
      const builder = ctx.bots.create({ orgId: project.orgId, name: 'Studio builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: builder.id })
      const baker = ctx.bots.create({ orgId: other.orgId, name: 'Bakery builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      linkPeer(ctx)
      const start = vi.spyOn(ctx.work, 'assignAndStart').mockResolvedValue()
      const proposal = await offerAtHome(ctx, [
        { project: project.id, kind: 'create', key: 'new', name: 'Coffee prices' },
        { project: other.id, kind: 'create', key: 'new', name: 'Bread prices' },
        { project: project.id, kind: 'update', task: task.code, computer: peer.id, agent: 'codex' },
        { project: other.id, kind: 'update', task: '@new', priority: 'High', agent: baker.id },
        { project: other.id, kind: 'start', task: '@new' },
        { project: project.id, kind: 'update', task: '@new', priority: 'Low' },
      ])
      expect(proposal.reply?.card).toMatchObject({ kind: 'proposal', rows: [
        { label: expect.stringContaining('in Coffee shop') },
        { label: expect.stringContaining('in Bakery (Bakery business)') },
        { label: expect.stringContaining('in Coffee shop') },
        { label: expect.stringContaining('in Bakery (Bakery business)') },
        { label: expect.stringContaining('in Bakery (Bakery business)') },
        { label: expect.stringContaining('in Coffee shop') },
      ] })
      expect(ctx.projects.task(task.id)?.ownerNode).not.toBe(peer.id)
      expect(start).not.toHaveBeenCalled()
      await proposal.decide(true, 'voice')
      expect(ctx.projects.task(task.id)).toMatchObject({ ownerNode: peer.id, agentId: 'codex' })
      expect(ctx.projects.board(project.id).find(task => task.name === 'Coffee prices')?.priority).toBe('Low')
      const bread = ctx.projects.board(other.id).find(task => task.name === 'Bread prices')
      expect(bread).toMatchObject({ priority: 'High' })
      expect(start).toHaveBeenCalledExactlyOnceWith(bread!.id, expect.anything())
      expect(proposal.history().at(-1)?.content).not.toContain('Could not')
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['busy', 'merger', 'access', 'excluded'] as const)('refuses to start a Home task on a %s assignment', async reason => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const builder = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: builder.id })
      if (reason === 'busy') ctx.projects.createTask({ projectId: project.id, name: 'Busy work', agentId: builder.id, status: 'In progress' })
      if (reason === 'merger') {
        const self = ctx.nodes.self()
        ctx.projects.setMerger(project.id, { nodeId: self.id, agentId: builder.id, name: 'Builder' })
        ctx.projects.setRouter(project.id, { nodeId: self.id, name: self.name, settings: { mergerBuilds: 'never' } })
      }
      if (reason === 'access') ctx.bots.update(builder.id, { runtime: 'grok' })
      if (reason === 'excluded') ctx.projects.update(project.id, { excludedBuildAgents: [ctx.nodes.self().id + ':' + builder.id] })
      const proposal = await offerAtHome(ctx, [{ project: project.id, kind: 'start', task: task.code }])
      expect(proposal.reply?.card).toBeUndefined()
      expect(proposal.reply?.content).toContain(reason === 'excluded'
        ? 'Kept out of building in Project settings. Open the task card to start it with its current assignee.'
        : reason === 'merger' ? 'mergerBuilds is "never"' : 'Assign a free fitting builder')
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', agentId: builder.id })
    } finally { await ctx.fiber.dispose() }
  })

  it('consumes a Home proposal declined by voice without running it', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const proposal = await offerAtHome(ctx, [{ project: project.id, kind: 'create', name: 'Menu' }])
      await proposal.decide(false, 'voice')
      expect(proposal.history().at(-1)?.content).toBe('Cancelled')
      await expect(proposal.decide(true)).rejects.toThrow('no longer available')
      expect(ctx.projects.board(project.id)).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    { kind: 'approve', task: 'TASK-1' },
    { kind: 'merge', task: 'TASK-1' },
    { kind: 'setting', field: 'access', value: 'full' },
    { kind: 'update', task: 'TASK-1', access: 'full' },
    { kind: 'update', task: 'TASK-1', status: 'Done' },
    { kind: 'create', name: 'Missing project', project: undefined },
    { kind: 'create', name: 'Unknown project', project: 'unknown' },
  ])('rejects the whole Home proposal containing $kind with an unsupported action or target', async forbidden => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const proposal = await offerAtHome(ctx, [
        { project: project.id, kind: 'create', name: 'Menu' },
        { project: project.id, ...forbidden },
      ], 'Please make these changes.', 'I put the changes on a proposal card.')
      expect(proposal.reply?.card).toBeUndefined()
      expect(proposal.reply?.content).toMatch(/^I put the changes on a proposal card\.\n\nNo proposal was made\. /)
      await expect(proposal.decide(true)).rejects.toThrow('no longer available')
      expect(ctx.projects.board(project.id)).toHaveLength(1)
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['Backlog', 'In progress'] as const)('moves a waiting task in %s to a linked builder after confirmation', async status => {
    const ctx = await core(true)
    try {
      const { project, task: started } = stuck(ctx)
      const builder = ctx.bots.create({ name: 'Studio builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: builder.id })
      if (status === 'In progress') ctx.projects.record(task.id, { status, dispatchState: 'queued' })
      linkPeer(ctx)
      const update = { kind: 'update' as const, task: task.code!, computer: peer.id, agent: 'codex' }
      expect(() => checkActions(project, ctx.projects.board(project.id), assignments(ctx, project), [{ ...update, task: started.id }])).toThrow('already started')
      const proposal = await offer(ctx, project.id, [update])
      expect(ctx.projects.task(task.id)?.agentId).toBe(builder.id)
      await proposal.decide(true)
      expect(ctx.projects.task(task.id)).toMatchObject({ ownerNode: peer.id, agentId: 'codex', agentName: 'Codex', status })
      if (status === 'In progress') expect(ctx.projects.task(task.id)?.dispatchState).toBe('queued')
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toBe('Done: Move ' + task.code + ' Menu to Codex on Omarchy.')
    } finally { await ctx.fiber.dispose() }
  })

  it('moves a task after branch setup fails and starts it with the linked builder', async () => {
    const ctx = await core(true)
    const remoteDir = join(dataDir, 'destination')
    const remote = await core(true, remoteDir)
    const failure = new Error('Cannot create task folder')
    const prepare = vi.spyOn(git, 'worktreeAdd').mockRejectedValueOnce(failure).mockRejectedValueOnce(failure).mockRejectedValueOnce(failure)
    try {
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Coffee shop' })
      const origin = project.folder!
      remote.projects.adopt(project)
      remote.projects.setFolder(project.id, testCheckout(remoteDir, join(remoteDir, 'checkout'), origin))
      const original = ctx.bots.create({ name: 'Original builder', role: 'builder', runtime: 'echo', model: 'm', instructions: '' })
      const builder = remote.bots.create({ name: 'Destination builder', role: 'builder', runtime: 'echo', model: 'm', instructions: '' }, { unscoped: true })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: original.id })
      const api = createApi(ctx, { ...host, local: true }).handlers
      await api['tasks.start']!(task.id)
      await vi.waitFor(() => expect(ctx.projects.task(task.id)).toMatchObject({
        status: 'Backlog', dispatchState: 'failed', firstStartedAt: expect.any(Number), startedBy: expect.any(String),
        error: 'Could not prepare the task branch. Check Git in the task folder. Cannot create task folder. Then press Start.',
      }), { timeout: 5_000 })
      expect(prepare).toHaveBeenCalledTimes(3)
      expect(ctx.projects.task(task.id)?.worktree).toBeUndefined()
      expect(ctx.projects.task(task.id)?.attempt).toBeUndefined()

      const computer = { ...peer, ...remote.nodes.self() }
      const scope = 'project:' + project.id
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([computer])
      vi.spyOn(ctx.nodes, 'knownBots').mockReturnValue(remote.bots.list())
      const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method, args, asking) => {
        if (method === 'tasks.start') remote.oplog.apply(scope, ctx.oplog.since(scope, {}))
        return createApi(remote, { ...host, local: false, peer: ctx.nodes.self().id, asking }).handlers[method]!(...args)
      })
      const proposal = await offer(ctx, project.id, [
        { kind: 'update', task: task.code, computer: computer.id, agent: builder.id },
        { kind: 'start', task: task.code },
      ])
      expect(ctx.projects.task(task.id)?.ownerNode).toBe(ctx.nodes.self().id)
      answer = 'Worked on the menu.'
      await proposal.decide(true)
      expect(ctx.projects.task(task.id)).toMatchObject({ ownerNode: computer.id, agentId: builder.id })
      expect(ctx.projects.task(task.id)?.error).toBeUndefined()
      expect(call).toHaveBeenCalledWith(computer.id, 'tasks.start', [task.id], AT_THE_WINDOW)
      await vi.waitFor(() => expect(requests).toContainEqual(expect.objectContaining({
        bot: expect.objectContaining({ id: builder.id }),
      })), { timeout: 5_000 })
    } finally {
      prepare.mockRestore()
      await ctx.fiber.dispose()
      await remote.fiber.dispose()
    }
  })

  it('refuses to move a failed task in Backlog after its builder made changes', async () => {
    const ctx = await core(true)
    try {
      const { project } = stuck(ctx)
      linkPeer(ctx)
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', ownerNode: ctx.nodes.self().id })
      const failed = ctx.projects.record(task.id, {
        status: 'Backlog', dispatchState: 'failed', changeSize: { files: 1, lines: 2, chars: 40 },
      })
      answer = 'I suggest moving Menu.\nPROPOSE: ' + JSON.stringify([{ kind: 'update', task: task.code, computer: peer.id, agent: 'codex' }])
      const api = createApi(ctx, { ...host, local: true }).handlers
      const { turnId } = api['projects.sparky.send']!(project.id, 'Move Menu to Omarchy.') as { turnId: string }
      const reply = () => ctx.sparkyDesk.history(project.id).find(message => message.id === turnId)
      await until(() => reply() !== undefined)
      expect(reply()?.content).toContain('has already started and cannot be moved to another computer.')
      expect(reply()?.card).toBeUndefined()
      expect(ctx.projects.task(task.id)).toEqual(failed)
    } finally { await ctx.fiber.dispose() }
  })

  it('shows local and linked agents, their runtimes and current work, and each computer’s memory state', async () => {
    const ctx = await core(true)
    try {
      const { project } = stuck(ctx)
      const call = linkPeer(ctx)
      call.mockImplementation(async (_id, method) => {
        if (method === 'bots.list') return peerBots
        if (method === 'tasks.work') return [{ taskId: 'running', taskLabel: 'TASK-250', agentId: 'codex' }]
        if (method === 'nodes.load') return { memoryPressure: true, latest: null, series: [] }
        throw new Error('Unavailable in test')
      })
      const local = sparkyOf(ctx.bots.list())!
      const self = ctx.nodes.self()
      ctx.sparkyDesk.send(project.id, 'What are the agents doing?', false)
      await until(() => requests.length === 1)
      const brief = requests[0]!.bot.instructions
      expect(brief).toContain(self.name + ' [' + self.id + '] (here, memory: unknown)')
      expect(brief).toContain(local.name + ' [' + local.id + '] (echo): idle')
      expect(brief).toContain('Omarchy [omarchy] (online, memory: short)')
      expect(brief).toContain('Codex [codex] (codex): TASK-250')
      expect(brief).toContain('Sparky [sparky] (local): idle')
    } finally { await ctx.fiber.dispose() }
  })

  it('identifies which linked computer did not provide live work and memory data', async () => {
    const ctx = await core(true)
    try {
      const { project } = stuck(ctx)
      linkPeer(ctx).mockImplementation(async (_id, method) => {
        if (method === 'bots.list') return peerBots
        throw new Error('The link did not reply')
      })
      ctx.sparkyDesk.send(project.id, 'What are the agents doing?', false)
      await until(() => requests.length === 1)
      expect(requests[0]!.bot.instructions).toContain([
        'Omarchy [omarchy] (online, memory: unknown)',
        '- No reply for current work',
        '- No reply for memory',
      ].join('\n'))
      expect(requests[0]!.bot.instructions).toContain('Codex [codex] (codex): unknown')
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['project', 'Home'])('gives %s chat each computer’s version and last update result', async chat => {
    const ctx = await core(true)
    try {
      const { project } = stuck(ctx)
      Object.assign(ctx.nodes.version, { version: '0.0.1029', lastUpdate: { outcome: 'succeeded', target: 'abcdef0123' } })
      const failed = {
        ...peer, version: '0.0.1028', updateError: 'Update to abcdef0 failed at install dependencies\nLong output',
        lastUpdate: { outcome: 'failed', target: 'abcdef0123' },
      }
      const offline = { ...peer, id: 'offline', name: 'Laptop', version: '0.0.1029', state: 'offline' as const }
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([failed, offline])
      const question = 'Which computers are up to date for ' + project.name + '?'
      if (chat === 'Home') ctx.sparkyDesk.sendHome(question)
      else ctx.sparkyDesk.send(project.id, question)
      await until(() => requests.length === 1)
      const brief = requests[0]!.bot.instructions
      expect(brief).toMatch(/\(here, memory: unknown\)\n- v0\.0\.1029 · Up to date · Update to abcdef0 succeeded/)
      expect(brief).toMatch(/Omarchy \[omarchy\] \(online,[^\n]+\)\n(?:- No reply[^\n]+\n)*- v0\.0\.1028 · 1 build behind · Update to abcdef0 failed at install dependencies/)
      expect(brief).toContain('Laptop [offline] (offline, memory: unknown)\n- v0.0.1029 · Up to date · No update result reported')
      expect(brief).not.toContain('Long output')
    } finally { await ctx.fiber.dispose() }
  })

  it('leaves older health notes out once newer results show the same checks passed', async () => {
    const ctx = await core(true)
    try {
      const { project, task } = stuck(ctx)
      let now = Date.now() - 1_000
      await ctx.plugin(Log, { dataDir, now: () => new Date(now) })
      const prefix = 'Merge checks fail without the change on ' + ctx.nodes.self().name + ': '
      const obsolete = ctx.coordinator.notify(project.id, prefix + 'Typecheck: Yesterday’s error.', undefined, 'old')
      ctx.coordinator.notify(project.id, prefix + 'Tests: Still failing.', undefined, 'current')
      ctx.coordinator.notify(project.id, prefix + 'Lint: Failed again.', undefined, 'regressed')
      const messages = ctx.coordinator.messages.bind(ctx.coordinator)
      const yesterday = Date.now() - 25 * 60 * 60_000
      vi.spyOn(ctx.coordinator, 'messages').mockImplementation(id => messages(id).map(message =>
        message.id === obsolete ? { ...message, ts: yesterday - 1_000 } : message))
      const check = (label: string, status: string, phase = 'merge', reused = false) =>
        ctx.log.write('info', 'check.finished', { projectId: project.id, taskId: task.id, data: { label, status, phase, reused } })
      now = yesterday
      check('Typecheck', 'passed')
      // Use a later clock for the results, then wait until they are in the journal's read window.
      now = Date.now() + 1
      check('Tests', 'passed', 'work')
      check('Tests', 'passed', 'merge', true)
      check('Lint', 'passed')
      now++
      check('Lint', 'failed')
      await wait(5)
      ctx.sparkyDesk.send(project.id, 'What is still failing?')
      await until(() => requests.length === 1)
      expect(requests[0]!.bot.instructions).not.toContain('Yesterday’s error')
      expect(requests[0]!.bot.instructions).toContain('Still failing')
      expect(requests[0]!.bot.instructions).toContain('Failed again')
      expect(ctx.coordinator.messages(project.id).find(message => message.id === obsolete)?.ok).not.toBe(true)
    } finally { await ctx.fiber.dispose() }
  })

  it('reads the project journals and fresh board before proposing fixes for the observed failures', async () => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      ctx.projects.record(task.id, { dispatchState: 'awaiting_merge', reviewNotice: '' })
      let now = Date.now() - 25 * 60 * 60_000
      await ctx.plugin(Log, { dataDir, now: () => new Date(now) })
      const fields = { projectId: project.id, taskId: task.id }
      ctx.log.write('warn', 'merge.blocked', { ...fields, msg: 'Outside the window' })
      now += 2 * 60 * 60_000
      ctx.log.write('warn', 'merge.blocked', { ...fields, data: { reason: 'Default branch advanced' } })
      ctx.log.write('warn', 'merge.blocked', { ...fields, data: { reason: 'Default branch advanced' } })
      ctx.log.write('warn', 'merge.blocked', { ...fields, data: { reason: 'A different merge block' } })
      ctx.log.write('warn', 'review.failed', { ...fields, msg: 'The review process stopped unexpectedly' })
      ctx.log.write('warn', 'review.failed', { ...fields, msg: 'The review process stopped unexpectedly' })
      ctx.log.write('info', 'repair.retried', { ...fields, data: { reason: 'The review stopped' } })
      ctx.log.write('info', 'repair.asked', { ...fields, data: { reason: 'The merge needs attention' } })
      ctx.log.write('info', 'task.stopped', { ...fields, by: AT_THE_WINDOW.for })
      ctx.log.write('warn', 'check.finished', {
        ...fields, data: { status: 'failed', untouchedFailedFiles: ['tests/connection.test.ts', 'tests/owned.test.ts'], ownFailedFiles: ['tests/owned.test.ts'] },
      })
      const lastSeenAt = now
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([
        { id: 'away', name: 'Build computer', url: 'http://away', state: 'offline', linkedAt: now, lastSeenAt, queued: [] },
        { id: 'reviewer', name: 'Review computer', url: 'http://reviewer', state: 'online', linkedAt: now, lastSeenAt, queued: [] },
      ])
      vi.spyOn(ctx.nodes, 'call').mockResolvedValue({
        entries: [{ ...fields, ts: new Date(now).toISOString(), event: 'review.failed', msg: 'The review process stopped unexpectedly' }],
        positions: ['end'], start: 'start', cursor: null, truncated: false,
      })
      const waiting = ctx.projects.createTask({ projectId: project.id, name: 'Sync inventory', ownerNode: 'away' })

      answer = ({ bot }) => {
        const blocks = /Default branch advanced \((\d+) occurrences/.exec(bot.instructions)?.[1]
        const stops = /The review process stopped unexpectedly \((\d+) occurrences/.exec(bot.instructions)?.[1]
        if (!blocks || !stops) return 'I need the journal counts.'
        return 'The default branch keeps advancing during merges, and a review process repeatedly stops.'
          + '\nPROPOSE: ' + JSON.stringify([
            { kind: 'create', name: 'Handle default branch updates during merge', prompt: 'Investigate the ' + blocks + ' blocks when the default branch advanced.', acceptance: 'A merge can recover when the default branch advances.' },
            { kind: 'create', name: 'Investigate repeated review stops', prompt: 'Investigate the ' + stops + ' review stops.', acceptance: 'Cover the failure and recovery in a test.' },
          ])
      }
      const { turnId } = ctx.sparkyDesk.send(project.id, 'Fix what is failing, including ' + task.code + '.')
      ctx.projects.record(task.id, { status: 'Done' })
      await until(() => requests.length === 1)
      const brief = requests[0]!.bot.instructions
      expect(brief).toContain('Default branch advanced (2 occurrences')
      expect(brief).toContain('A different merge block (1 occurrence')
      expect(brief).toContain('The review process stopped unexpectedly (3 occurrences; 1 distinct task: ' + task.code)
      expect(brief).toContain('tests/connection.test.ts (1 affected task')
      expect(brief).toContain('1 repaired alone, 1 handed to you, 1 moved by hand (33%)')
      expect(brief).toContain('The merge needs attention (1)')
      expect(brief).toContain('Build computer (offline, last seen ' + new Date(lastSeenAt).toISOString() + ')')
      expect(brief).toContain('Waiting on it: ' + waiting.code + ' Sync inventory')
      expect(brief).toContain('Journal unavailable on: Build computer')
      expect(brief).not.toMatch(/Outside the window|tests\/owned\.test\.ts|Waiting for its merge/)
      expect(brief).toContain(JSON.stringify({ task: task.code, name: task.name, status: 'Done' }).slice(0, -1) + ',')
      expect(brief).toContain('propose concrete create actions')
      await until(() => cards(ctx.sparkyDesk.history(project.id), 'proposal').length === 1)
      expect(ctx.sparkyDesk.history(project.id).find(message => message.id === turnId)?.card).toMatchObject({
        kind: 'proposal', available: true, rows: [
          { label: 'Create 2 tasks', details: [
            expect.stringContaining('What to do: Investigate the 2 blocks when the default branch advanced.'),
            expect.stringContaining('What to do: Investigate the 3 review stops.'),
          ] },
        ],
      })
      expect(ctx.projects.board(project.id).map(each => each.id)).toEqual(expect.arrayContaining([task.id, waiting.id]))
      expect(ctx.projects.board(project.id)).toHaveLength(2)
    } finally { await ctx.fiber.dispose() }
  })

  it('reads all current person decisions, including project-level ones, from the desktop', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Decision list' })
      ctx.projects.setReview(project.id, 'person')
      const current = ctx.projects.project(project.id)!
      const tasks = Array.from({ length: 27 }, (_, i) => {
        const task = ctx.projects.createTask({ projectId: project.id, name: 'Approval ' + i })
        ctx.projects.record(task.id, { status: 'Review', result: 'Finished.' })
        return task
      })
      const repair = ctx.projects.createTask({ projectId: project.id, name: 'Automatic repair' })
      ctx.projects.record(repair.id, { status: 'Review', dispatchState: 'awaiting_merge', reviewNotice: MERGE_CARD_CONFLICT })
      const stall = { since: Date.now() - 31 * 60_000, at: Date.now(), text: 'The merge turn cannot be read.' }
      activeMergeStalls(ctx).set(project.id, stall)
      expect(ctx.sparkyDesk.snapshot(current).groups.find(group => group.decision === 'look')).toMatchObject({ more: 2 })
      expect(ctx.sparkyDesk.snapshot(current, undefined, { complete: true }).groups.find(group => group.decision === 'running')?.items)
        .toContainEqual(expect.objectContaining({ taskId: repair.id, repairing: true }))

      const { handlers } = createApi(ctx, { local: true, openExternal: async () => {}, pickFolder: async () => undefined })
      const client = buildApi(async <T>(method: string, ...args: unknown[]) => await handlers[method]!(...args) as T, () => () => {})
      const decisions = await client.projects.sparky.decisions(project.id)
      expect(decisions).toEqual({
        at: expect.any(Number),
        items: expect.arrayContaining([
          ...tasks.map(task => ({ taskId: task.id, name: task.name, reason: 'Ready for your review.', personAction: 'Record your review decision on the task card.' })),
          { name: 'Merge turn stalled', reason: stall.text, since: stall.since, personAction: 'Check the project merge turn.' },
        ]),
      })
      expect(decisions.items).toHaveLength(tasks.length + 1)
    } finally { await ctx.fiber.dispose() }
  })

  it('returns the same failure evidence to a coordinator without posting to chat', async () => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      await ctx.plugin(Log, { dataDir })
      ctx.log.write('warn', 'merge.blocked', { projectId: project.id, taskId: task.id, msg: 'Default branch advanced' })
      const host: ApiHost = { openExternal: async () => {}, pickFolder: async () => undefined, scope: 'coordinate', local: false }
      const api = createApi(ctx, host).handlers
      const overview = await api['projects.sparky.overview']!(project.id)
      const chat = await ctx.sparkyDesk.latestStatus(project.id, null)
      expect(overview).toMatchObject({
        failures: chat.failures,
        groups: [{ decision: 'checks', items: [{
          code: task.code, reason: chat.groups[0]?.items[0]?.reason, causeCode: 'checks-failed',
          since: expect.any(Number), repairing: false, personAction: expect.any(String),
        }] }],
      })
      expect(chat.failures).toContain('Default branch advanced (1 occurrence')
      expect(ctx.sparkyDesk.history(project.id)).toEqual([])
      const act = createApi(ctx, { ...host, scope: 'act' }).handlers
      expect(() => act['projects.sparky.overview']!(project.id)).toThrow()
    } finally { await ctx.fiber.dispose() }
  })

  it('returns the active window merge stall to a connected coordinator', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const alert = { since: Date.now() - 31 * 60_000, at: Date.now(), text: 'The merge turn cannot be read.' }
      activeMergeStalls(ctx).set(project.id, alert)
      const host: ApiHost = { openExternal: async () => {}, pickFolder: async () => undefined, scope: 'coordinate', local: false }
      const api = createApi(ctx, host).handlers
      const readOverview = () => overview({
        call: async <T>(method: string, args: unknown[] = []) => await api[method]!(...args) as T,
      })
      expect((await readOverview()).needsPerson).toContainEqual({
        project: { id: project.id, name: project.name },
        name: 'Merge turn stalled', reason: alert.text, since: alert.since, action: 'Check the project merge turn.',
      })
      activeMergeStalls(ctx).delete(project.id)
      expect((await readOverview()).needsPerson.some(item => item.reason === alert.text)).toBe(false)
    } finally { await ctx.fiber.dispose() }
  })

  it('settles a proposal at stream EOF and keeps it confirmable after reopening the runtime', async () => {
    const ctx = await core()
    let projectId: string
    let proposalId: string
    try {
      await ctx.plugin(LiveTurns)
      projectId = stuck(ctx).project.id
      const seen: string[] = []
      ctx.on('turn/event', event => {
        if ('chatId' in event && event.chatId === sparkyChatId(projectId)) seen.push(event.type)
      })
      // Echo yields text and closes without a separate final chunk.
      proposalId = (await offer(ctx, projectId, [{ kind: 'goal', goal: 'Roast coffee' }])).id
      expect(seen).toContain('turn/start')
      expect(ctx.live.list()).toEqual([])
    } finally { await ctx.fiber.dispose() }

    const reopened = await core()
    try {
      expect(reopened.sparkyDesk.history(projectId)).toContainEqual(expect.objectContaining({
        id: proposalId, card: expect.objectContaining({ kind: 'proposal', available: true }),
      }))
      const api = createApi(reopened, { ...host, local: true }).handlers
      await api['projects.sparky.decideProposal']!(projectId, proposalId, true, 'button')
      expect(reopened.projects.project(projectId)?.goal).toBe('Roast coffee')
      expect(reopened.sparkyDesk.history(projectId)).toContainEqual(expect.objectContaining({
        id: proposalId, card: expect.objectContaining({ kind: 'proposal', available: false }),
      }))
      await expect(api['projects.sparky.decideProposal']!(projectId, proposalId, true, 'button')).rejects.toThrow('no longer available')
    } finally { await reopened.fiber.dispose() }
  })

  it('clears the live snapshot if answer finalization fails before a terminal event', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(LiveTurns)
      const chatId = sparkyChatId(stuck(ctx).project.id)
      const errors: string[] = []
      ctx.on('turn/event', event => {
        if (event.type === 'turn/error' && event.chatId === chatId) errors.push(event.error)
      })
      ctx.chats.converse({
        id: chatId, botId: sparkyOf(ctx.bots.list())!.id, readOnly: true,
        finish: () => { throw new Error('Could not save the answer.') },
      }, 'What changed?')
      await until(() => errors.length > 0)
      expect(errors).toEqual(['Could not save the answer.'])
      expect(ctx.live.list()).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('hides the protocol and rejects invalid payloads and privileged or extra fields', () => {
    expect(splitProposal('Here is a plan.\nPROPO')).toEqual({ text: 'Here is a plan.' })
    const json = '[{"kind":"create","name":" Menu ","waits":[]}]'
    expect(splitProposal('Here is a plan.\nPROPOSE: ' + json)).toEqual({ text: 'Here is a plan.', json })
    expect(parseProposal(json)).toEqual([{ kind: 'create', name: 'Menu', waits: [] }])
    for (const payload of [
      '[]', '{', '[null]', '[{"kind":"approve","task":"TASK-1"}]',
      '[{"kind":"merge","task":"TASK-1"}]', '[{"kind":"access","access":"full"}]',
      '[{"kind":"update","task":"TASK-1","status":"Done"}]',
      '[{"kind":"create","name":"Menu","priority":"Urgent"}]',
      '[{"kind":"create","name":"Menu","router":true,"agent":"builder"}]',
      '[{"kind":"note","task":"TASK-1","note":" "}]',
      '[{"kind":"goal","goal":"Ship","permissions":"full"}]',
    ]) expect(() => parseProposal(payload)).toThrow()
  })

  it('rejects permissions, unrelated settings and malformed setting values', () => {
    const parse = (field: string, value: unknown) => parseProposal(JSON.stringify([{ kind: 'setting', field, value }]))
    for (const field of ['access', 'allow', 'allowedCommands', 'folder', 'mergeSensitivePaths', 'routerSettings', '__proto__']) {
      expect(() => parse(field, 'full')).toThrow('Only you can change access, allowed commands')
    }
    for (const [field, value] of [
      ['autoRun', 'true'], ['router', { moves: true, settings: {} }],
      ['merger', { nodeId: 'node', agentId: 'agent', name: 'Untrusted' }],
      ['mergeMaxLines', 5_001], ['mergeMaxDiff', -1], ['checkMinutes', 4], ['reviewRoundLimit', 0],
    ] as const) expect(() => parse(field, value)).toThrow('Invalid value')
  })

  it('directs permission changes to Project settings even if the model tries to propose one', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      answer = 'PROPOSE: [{"kind":"setting","field":"access","value":"full"}]'
      const replies = new Map<string, ChatMessage>()
      ctx.on('turn/event', event => {
        if (event.type === 'turn/done') replies.set(event.turnId, event.message)
      })
      const { turnId } = ctx.sparkyDesk.send(project.id, 'Give the agents full access.', true)
      await until(() => replies.has(turnId))
      const reply = replies.get(turnId)
      expect(reply?.content).toContain('No proposal was made.')
      expect(reply?.content).toContain('Only you can change access, allowed commands, or other settings that grant agents more permissions, in Project settings.')
      expect(reply?.card).toBeUndefined()
      expect(requests.at(-1)?.bot.instructions).toContain('Only you can change access')
      expect(ctx.projects.project(project.id)?.access).toBe(project.access)
    } finally { await ctx.fiber.dispose() }
  })

  it('parses built-in and custom project themes with the theme validator', () => {
    const parse = (value: unknown) => parseProposal(JSON.stringify([{ kind: 'setting', field: 'theme', value }]))
    const custom = { name: ' Deep violet ', version: 1, scheme: 'dark', tokens: { '--bg-rgb': '#141022' } }
    expect(parse('matrix')).toEqual([{ kind: 'setting', field: 'theme', value: 'matrix' }])
    expect(parse(custom)).toEqual([{ kind: 'setting', field: 'theme', value: { ...custom, name: 'Deep violet' } }])
    expect(() => parse('custom-unknown')).toThrow('Choose a built-in theme or a custom palette.')
    expect(() => parse({ ...custom, tokens: { '--bg-rgb': 'red' } })).toThrow('Invalid value for --bg-rgb.')
  })

  it('shows a project theme change, refuses an invalid palette and saves only on confirmation', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      ctx.projects.update(project.id, { theme: 'ember-night' })
      const before = ctx.projects.project(project.id)!
      const action = { kind: 'setting', field: 'theme', value: 'matrix' }
      const canceled = await offer(ctx, project.id, [action])
      expect(cards(ctx.sparkyDesk.history(project.id), 'proposal').at(-1)?.card).toMatchObject({
        rows: [{
          label: 'Change the project theme', details: ['Current: Ember', 'Proposed: Matrix'],
          theme: { current: 'ember-night', proposed: 'matrix' },
        }],
      })
      expect(ctx.projects.project(project.id)).toEqual(before)
      await canceled.decide(false)
      expect(ctx.projects.project(project.id)).toEqual(before)

      answer = 'PROPOSE: ' + JSON.stringify([{ ...action, value: 'unknown' }])
      const replies = new Map<string, ChatMessage>()
      ctx.on('turn/event', event => {
        if (event.type === 'turn/done') replies.set(event.turnId, event.message)
      })
      const { turnId } = ctx.sparkyDesk.send(project.id, 'Change the theme.', true)
      await until(() => replies.has(turnId))
      const refused = replies.get(turnId)
      expect(refused?.card).toBeUndefined()
      expect(refused?.content).toContain('No proposal was made. Choose a built-in theme or a custom palette.')
      expect(ctx.projects.project(project.id)).toEqual(before)

      const confirmed = await offer(ctx, project.id, [action])
      await confirmed.decide(true)
      expect(ctx.projects.project(project.id)).toEqual({ ...before, updatedAt: expect.any(Number), theme: 'matrix' })
    } finally { await ctx.fiber.dispose() }
  })

  it('shows both values for each setting and writes only after confirmation', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const { id: nodeId, name } = ctx.nodes.self()
      const agent = sparkyOf(ctx.bots.list())!
      ctx.projects.setReview(project.id, 'person')
      const before = ctx.projects.setMergePolicy(project.id, ['private/**'], 700, 80_000, 12)
      const changes = [
        ['review', 'reviewer', 'Person', 'Reviewer agent'],
        ['reviewLimit', 0, '5', '0 (no limit)'],
        ['reviewRoundLimit', 4, '3', '4'],
        ['router', 'here', 'Nobody', name + ' (task moves off)'],
        ['routerMoves', true, name + ' (task moves off)', name + ' (task moves on)'],
        ['excludedBuildAgents', [nodeId + ':' + agent.id], 'None', nodeId + ':' + agent.id],
        ['merger', { nodeId, agentId: agent.id }, 'You, on GitHub', agent.name + ' on ' + name.split(' · ')[0]],
        ['mergeAfterApproval', true, 'Ask me to merge', 'Merge on its own'],
        ['mergeMaxLines', 900, '700 lines', '900 lines'],
        ['mergeMaxDiff', 100_000, '80,000 characters', '100,000 characters'],
        ['checkMinutes', 20, '12 minutes', '20 minutes'],
        ['selfRepair', false, 'On', 'Off'],
        ['learnAlone', false, 'On', 'Off'],
        ['rebalanceWaiting', false, 'On', 'Off'],
        ['autoRun', true, 'Off', 'On'],
      ] as const
      const proposal = await offer(ctx, project.id, changes.map(([field, value]) => ({ kind: 'setting', field, value })))
      const card = cards(ctx.sparkyDesk.history(project.id), 'proposal').at(-1)?.card
      expect(card?.kind === 'proposal' && card.rows.map(row => row.details)).toEqual(
        changes.map(([, , current, next]) => ['Current: ' + current, 'Proposed: ' + next]),
      )
      expect(ctx.projects.project(project.id)).toEqual(before)
      await proposal.decide(true)
      expect(ctx.projects.project(project.id)).toMatchObject({
        review: 'reviewer', reviewLimit: 0, reviewRoundLimit: 4, router: { nodeId, moves: true },
        merger: { nodeId, agentId: agent.id }, mergeAfterApproval: true, mergeMaxLines: 900, mergeMaxDiff: 100_000,
        checkMinutes: 20, selfRepair: false, rebalanceWaiting: false, learnAlone: false, autoRun: true,
        mergeSensitivePaths: ['private/**'],
        excludedBuildAgents: [nodeId + ':' + agent.id],
      })
      expect(ctx.projects.project(project.id)?.access).toBe(before.access)
      const person = await offer(ctx, project.id, [
        { kind: 'setting', field: 'merger', value: null }, { kind: 'setting', field: 'router', value: 'nobody' },
      ])
      await person.decide(true)
      expect(ctx.projects.project(project.id)?.merger).toBeUndefined()
      expect(ctx.projects.project(project.id)?.router).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('leaves canceled and stale settings proposals unapplied', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const action = { kind: 'setting', field: 'autoRun', value: true }
      const canceled = await offer(ctx, project.id, [action])
      await canceled.decide(false)
      expect(ctx.projects.project(project.id)?.autoRun).toBeUndefined()

      const stale = await offer(ctx, project.id, [action, { kind: 'setting', field: 'reviewRoundLimit', value: 4 }])
      ctx.projects.setReviewRoundLimit(project.id, 2)
      await stale.decide(true)
      expect(ctx.projects.project(project.id)?.autoRun).toBeUndefined()
      expect(ctx.projects.project(project.id)?.reviewRoundLimit).toBe(2)
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toContain('Ask Sparky for a new proposal')
    } finally { await ctx.fiber.dispose() }
  })

  it('checks task scope, assignment, cycle and the combined dependency edits', async () => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      const second = ctx.projects.createTask({ projectId: project.id, name: 'Second', parents: [task.id] })
      const other = ctx.projects.create({ orgId: project.orgId, name: 'Other' })
      const foreign = ctx.projects.createTask({ projectId: other.id, name: 'Foreign' })
      const check = (actions: unknown[]) => checkActions(ctx.projects.project(project.id)!, ctx.projects.board(project.id),
        assignments(ctx, project), parseProposal(JSON.stringify(actions)))
      expect(() => check([{ kind: 'start', task: foreign.id }])).toThrow('not in this project')
      expect(() => check([{ kind: 'update', task: task.id, waits: [second.id] }])).toThrow('create a cycle')
      expect(() => check([{ kind: 'create', name: 'Menu', computer: 'fake' }])).toThrow('known computer')
      expect(() => check([{ kind: 'create', name: 'Menu', computer: ctx.nodes.self().id, agent: 'fake' }])).toThrow('agent is unavailable')
      expect(() => check([{ kind: 'create', name: 'Menu', router: true }])).toThrow('routing is off')
      expect(() => check([{ kind: 'close-cycle', cycle: 2 }])).toThrow('current open cycle')
      expect(() => check([{ kind: 'setting', field: 'merger', value: { nodeId: ctx.nodes.self().id, agentId: 'fake' } }])).toThrow('available merging agent')
      expect(() => check([{ kind: 'setting', field: 'routerMoves', value: true }])).toThrow('routing computer first')
      expect(() => check([
        { kind: 'setting', field: 'autoRun', value: true }, { kind: 'setting', field: 'autoRun', value: false },
      ])).toThrow('one change per setting')
      const create = { kind: 'create', name: 'Charts', key: 'charts' }
      const wait = { kind: 'update', task: task.code, waits: ['@charts'] }
      expect(() => check([wait, create])).toThrow('Task @charts is not in this project')
      expect(() => check([create, create])).toThrow('Duplicate task key')
      expect(() => check([{ ...create, waits: [task.code], waitReasons: { [task.code!]: 'Charts needs the checkout result.' } }, wait])).toThrow('create a cycle')
      expect(() => check([{ ...create, waits: ['@charts'], waitReasons: { '@charts': 'Charts needs the chart data.' } }])).toThrow('Task @charts is not in this project')
      expect(check([
        { kind: 'drop-wait', task: second.id, parent: task.id },
        { kind: 'update', task: task.id, waits: [second.id] },
        { kind: 'note', task: task.id, note: 'Look at the logs' },
        { kind: 'stop', task: second.id },
        { kind: 'review-again', task: task.id },
        { kind: 'send-back', task: task.id, note: 'Fix the checks' },
      ]).map(entry => entry.call)).toEqual([
        ['tasks.update', second.id, { parents: [] }, project.id],
        ['tasks.update', task.id, { parents: [second.id] }, project.id],
        ['tasks.note', task.id, 'Look at the logs'],
        ['tasks.stop', second.id],
        ['tasks.reviewAgain', task.id],
        ['tasks.sendBack', task.id, 'Fix the checks', reviewDeliveryRevision(ctx.projects.task(task.id)!)],
      ])
    } finally { await ctx.fiber.dispose() }
  })

  it('replaces incompatible agents on creates and updates, keeps fitting agents, and clears old failures', async () => {
    const ctx = await core()
    try {
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Coffee shop' })
      const grok = ctx.bots.create({ name: 'Grok 1', role: 'builder', runtime: 'grok', model: '', instructions: '' })
      const builder = ctx.bots.create({ name: 'Local builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const named = ctx.bots.create({ name: 'Named builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      ctx.projects.setAccess(project.id, 'full')
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Checkout', agentId: grok.id })
      ctx.projects.setAccess(project.id, 'ask')
      ctx.projects.record(task.id, { dispatchState: 'failed', failures: 3, error: 'Full access required', waitNotice: 'Old notice' })
      const proposal = await offer(ctx, project.id, [
        { kind: 'create', name: 'Menu', agent: grok.id },
        { kind: 'update', task: task.id, agent: grok.id },
        { kind: 'create', name: 'Prices', agent: named.id },
      ])
      const message = ctx.sparkyDesk.history(project.id).find(each => each.id === proposal.id)
      const reason = 'Grok 1 cannot build this task at the project’s access level, so Sparky chose Local builder.'
      expect(message?.content).toContain(reason)
      const rows = message?.card?.kind === 'proposal' ? message.card.rows : []
      expect(rows.map(row => row.details.includes(reason))).toEqual([true, true, false])

      await proposal.decide(true)
      const updated = ctx.projects.task(task.id)
      expect(updated?.agentId).toBe(builder.id)
      expect(updated?.error).toBeUndefined()
      expect(updated?.waitNotice).toBeUndefined()
      expect(updated?.dispatchState).toBeUndefined()
      expect(updated?.failures).toBeUndefined()
      const created = ctx.projects.board(project.id).filter(each => each.id !== task.id)
      expect(created.map(each => [each.name, each.agentId])).toEqual(expect.arrayContaining([
        ['Menu', builder.id], ['Prices', named.id],
      ]))
    } finally { await ctx.fiber.dispose() }
  })

  it('leaves the create for the router when no builder fits on the proposed computer', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const self = ctx.nodes.self()
      ctx.projects.setRouter(project.id, { nodeId: self.id, name: self.name, moves: true })
      const grok = ctx.bots.create({ name: 'Grok 1', role: 'builder', runtime: 'grok', model: '', instructions: '' })
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu', agent: grok.id }])
      const message = ctx.sparkyDesk.history(project.id).find(each => each.id === proposal.id)
      expect(message?.content).toContain('Grok 1 cannot build this task at the project’s access level, so Sparky chose the router.')
      await proposal.decide(true)
      const task = ctx.projects.board(project.id).find(each => each.name === 'Menu')
      expect(task?.agentId).toBeUndefined()
      expect(task?.placement).toBeDefined()
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    ['edit', 'editing files'],
    ['run', 'running the project check'],
  ] as const)('replaces a proposal builder when %s is denied and keeps it once both checks pass', async (capability, missing) => {
    const ctx = await core()
    try {
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Build access' })
      const claude = ctx.bots.create({ name: 'Claude', role: 'builder', runtime: 'claude-code', model: '', instructions: '' })
      const fallback = ctx.bots.create({ name: 'Fallback', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const passed = { read: true, edit: true, run: true, commit: false, github: false }
      const check = { at: Date.now(), folderReady: true, passed }
      ctx.bots.saveAccessCheck(claude.id, { ...check, passed: { ...passed, [capability]: false } })

      const blocked = await offer(ctx, project.id, [{ kind: 'create', name: 'First build', agent: claude.id }])
      expect(ctx.sparkyDesk.history(project.id).find(message => message.id === blocked.id)?.content)
        .toContain(`Claude: Access check failed for ${missing}, so Sparky chose Fallback.`)
      await blocked.decide(true)
      expect(ctx.projects.board(project.id)).toMatchObject([{ name: 'First build', agentId: fallback.id }])

      ctx.bots.saveAccessCheck(claude.id, check)
      const allowed = await offer(ctx, project.id, [{ kind: 'create', name: 'Second build', agent: claude.id }])
      await allowed.decide(true)
      expect(ctx.projects.board(project.id).find(task => task.name === 'Second build')?.agentId).toBe(claude.id)
    } finally { await ctx.fiber.dispose() }
  })

  it('checks the receiving computer’s access level when replacing a peer agent', async () => {
    const ctx = await core(true)
    try {
      const { project } = stuck(ctx)
      const full = ctx.projects.setAccess(project.id, 'full')
      const peer = {
        id: 'peer', name: 'Peer', url: 'http://peer', state: 'online' as const, linkedAt: 0, queued: [],
      }
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
      vi.spyOn(ctx.roster, 'list').mockReturnValue([{
        nodeId: peer.id, name: peer.name, busy: 0, agents: [
          { id: 'full-only', name: 'Full only', role: 'builder', runtime: 'echo', accessLevels: ['full'] },
          { id: 'fits', name: 'Fits both', role: 'builder', runtime: 'echo', accessLevels: ['ask', 'full'] },
        ],
      }])
      const [action] = checkActions(full, [], assignments(ctx, full), [{ kind: 'create', name: 'Menu', agent: 'full-only' }])
      expect(action?.call).toEqual(['tasks.create', { projectId: full.id, name: 'Menu', ownerNode: peer.id, agentId: 'fits', pin: false }])
      expect(action?.assignmentReason).toContain('Sparky chose Fits both.')
    } finally { await ctx.fiber.dispose() }
  })

  it('reserves the merger for last while other builders are free and rechecks builders at confirmation', async () => {
    const ctx = await core(true)
    try {
      const { project } = stuck(ctx)
      const self = ctx.nodes.self()
      const local = ctx.bots.create({ name: 'Laptop builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Waiting', agentId: local.id })
      ctx.projects.setMerger(project.id, { nodeId: self.id, agentId: local.id, name: self.name })
      const peer = { id: 'mini', name: 'Mini', url: 'http://mini', state: 'online' as const, linkedAt: 0, queued: [] }
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
      vi.spyOn(ctx.roster, 'list').mockReturnValue([{
        nodeId: peer.id, name: peer.name, busy: 1, agents: [
          { id: 'busy', name: 'Codex 2', role: 'builder', runtime: 'echo', accessLevels: ['ask'] },
          { id: 'free', name: 'Free builder', role: 'builder', runtime: 'echo', accessLevels: ['ask'] },
        ],
      }])
      const other = ctx.projects.create({ orgId: project.orgId, name: 'Other project' })
      ctx.projects.createTask({ projectId: other.id, name: 'Build', ownerNode: peer.id, agentId: 'busy', status: 'In progress' })
      const check = (actions: unknown[]) => {
        const current = ctx.projects.project(project.id)!
        return checkActions(current, ctx.projects.board(project.id), assignments(ctx, current), parseProposal(JSON.stringify(actions)))
      }
      const actions = check([
        { kind: 'create', name: 'From agent', agent: local.id },
        { kind: 'create', name: 'From computer', computer: self.id },
        { kind: 'update', task: task.id, agent: 'busy' },
      ])
      expect(actions.map(({ call }) => call[0] === 'tasks.create' ? call[1].agentId : call[0] === 'tasks.update' ? call[2].agentId : null))
        .toEqual(['free', 'free', 'free'])
      expect(actions[0]?.assignmentReason).toContain('mergerBuilds is "last"')
      expect(actions[2]?.assignmentReason).toContain('Codex 2 is busy with another task')

      const stale = await offer(ctx, project.id, [{ kind: 'create', name: 'Stale assignment', agent: 'free' }])
      ctx.projects.createTask({ projectId: project.id, name: 'Second build', ownerNode: peer.id, agentId: 'free', status: 'In progress' })
      await stale.decide(true)
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content)
        .toContain('Done: Create Stale assignment. The confirmed assignment is no longer available. Created unassigned.')
      const created = ctx.projects.board(project.id).find(task => task.name === 'Stale assignment')
      expect(created?.status).toBe('Backlog')
      expect(created?.agentId).toBeUndefined()

      expect(check([{ kind: 'create', name: 'Use the last computer', computer: self.id }])[0]?.call)
        .toEqual(['tasks.create', { projectId: project.id, name: 'Use the last computer', ownerNode: self.id, agentId: local.id, pin: false }])

      ctx.projects.setRouter(project.id, { nodeId: self.id, name: 'Router', moves: true, settings: { mergerBuilds: 'never' } })
      const invalidIntro = 'Laptop builder will build Menu.'
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu', agent: local.id }], invalidIntro)
      const message = ctx.sparkyDesk.history(project.id).find(each => each.id === proposal.id)
      expect(message?.content).toContain('mergerBuilds is "never" for the merging computer in Project settings, so Sparky chose the router.')
      expect(message?.content).not.toContain(invalidIntro)
      expect(check([{ kind: 'create', name: 'Menu', agent: 'busy' }])[0]?.call)
        .toEqual(['tasks.create', { projectId: project.id, name: 'Menu' }])
      expect(check([{ kind: 'create', name: 'Menu', router: true }])[0]?.assignmentReason)
        .toContain('mergerBuilds is "never"')
    } finally { await ctx.fiber.dispose() }
  })

  it('assigns a Home proposal to the merging computer when mergerBuilds is any', async () => {
    const ctx = await core(true)
    try {
      const { project } = stuck(ctx)
      const self = ctx.nodes.self()
      const builder = ctx.bots.create({ name: 'Merger builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const other = ctx.bots.create({ name: 'Other builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const studio = { ...peer, id: 'studio', name: 'Mac Studio' }
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([studio])
      vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method) => {
        if (method === 'projects.folderReady') return true
        if (method === 'router.status') return {
          version: ROUTING_VERSION, at: Date.now(), nodeId, name: studio.name,
          stopped: false, updating: false, updatePending: false, takes: true,
          limit: 1, working: 0, queued: 0, builders: [{ ...builder, free: true }],
          projects: { [project.id]: { folder: true, held: false, builders: [builder.id] } },
        } satisfies RouterStatus
        throw new Error('Unavailable in test')
      })
      ctx.projects.setMerger(project.id, { nodeId: studio.id, agentId: builder.id, name: studio.name })
      ctx.projects.setRouter(project.id, { nodeId: self.id, name: self.name, moves: true, settings: { mergerBuilds: 'any' } })
      const proposal = await offerAtHome(ctx, [
        { project: project.id, kind: 'create', name: 'Menu', computer: studio.id, agent: builder.id },
      ], 'Assign Menu in ' + project.name + ' to the Mac Studio.')
      const instructions = requests.at(-1)?.bot.instructions
      expect(instructions).toContain('Mac Studio [studio]: ' + builder.name + ' [' + builder.id + ']')
      expect(instructions).toContain(other.name + ' [' + other.id + ']')
      expect(proposal.reply?.card).toMatchObject({ rows: [{ details: expect.arrayContaining(['Assignment: Merger builder on Mac Studio']) }] })
      await proposal.decide(true)
      expect(ctx.projects.board(project.id)).toContainEqual(expect.objectContaining({
        name: 'Menu', ownerNode: studio.id, agentId: builder.id,
      }))
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['project', 'Home'])('creates tasks after other tasks and the open cycle changed in %s chat', async chat => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      const need = `Prices needs the result of ${task.code}.`
      const actions = [{ kind: 'create', name: 'Menu' },
        { kind: 'create', name: 'Prices', waits: [task.code], waitReasons: { [task.code!]: need } }]
      const proposal = chat === 'Home'
        ? await offerAtHome(ctx, actions.map(action => ({ ...action, project: project.id })), need)
        : await offer(ctx, project.id, actions, 'Here are the tasks.', need)
      ctx.projects.updateTask(task.id, { name: 'Renamed checkout', status: 'Backlog' })
      ctx.projects.createTask({ projectId: project.id, name: 'Other work' })
      ctx.projects.closeCycle(project.id, ctx.projects.currentCycleId(project.id)!)
      await proposal.decide(true)
      const board = ctx.projects.board(project.id)
      const cycleId = ctx.projects.currentCycleId(project.id)
      expect(board.find(each => each.name === 'Menu')).toMatchObject({ cycleId })
      expect(board.find(each => each.name === 'Prices')).toMatchObject({ cycleId, parents: [task.id] })
    } finally { await ctx.fiber.dispose() }
  })

  it('removes stored stopped-task proposals for Done tasks and keeps only the newest per open task', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const create = (name: string) => ctx.projects.createTask({ projectId: project.id, name })
      const stop = (task: Task) => ctx.projects.record(task.id, { dispatchState: 'failed', failures: 2, error: 'The builder stopped.' })
      const open = stop(create('Open task'))
      const finished = stop(create('Finished task'))
      const entries = [open, finished, open].map((task, index) => {
        const id = 'task-stop-stored-' + index
        const at = Date.now() + index
        ctx.chats.postOnce(sparkyChatId(project.id), {
          id, role: 'assistant', at, content: 'Investigate ' + task.code,
          card: { kind: 'proposal', intro: '', rows: [], available: true },
        })
        const key = taskStop(task, ctx.nodes.self().version ?? 'unknown')!.key
        return ['task-stop:' + project.id + ':' + id, { id, actions: [], checked: [], stop: { taskId: task.id, key } }] as const
      })
      const file = join(dataDir, 'sparky-proposals.json')
      writeFileSync(file, JSON.stringify(Object.fromEntries(entries)))
      ctx.projects.record(finished.id, { status: 'Done' })
      const available = () => cards(ctx.sparkyDesk.history(project.id), 'proposal').filter(message => message.card?.kind === 'proposal' && message.card.available)
      expect(available().map(message => message.id)).toEqual([entries[2]![1].id])
      expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')))).toEqual([entries[2]![0]])
      await ctx.sparkyDesk.decideProposal(project.id, entries[2]![1].id, false, 'button', AT_THE_WINDOW.for, vi.fn())
      expect(available()).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['update', 'start'])('removes a proposal to %s a task whose state changed', async kind => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const builder = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: builder.id })
      const action = kind === 'update' ? { kind, task: task.code, prompt: 'Proposed text' } : { kind, task: task.code }
      const proposal = await offer(ctx, project.id, [action])
      ctx.projects.updateTask(task.id, { status: 'In progress', prompt: 'New text' })
      expect(ctx.sparkyDesk.history(project.id).find(message => message.id === proposal.id)?.card).toMatchObject({ available: false })
      await expect(proposal.decide(true)).rejects.toThrow('no longer available')
      expect(ctx.projects.task(task.id)?.prompt).toBe('New text')
    } finally { await ctx.fiber.dispose() }
  })

  it('shows named waits on the confirmation card and saves the actual IDs of tasks created in the proposal', async () => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      const need = 'Exports needs the chart data.'
      const proposal = await offer(ctx, project.id, [
        { kind: 'create', name: 'Charts', key: 'charts' },
        { kind: 'create', name: 'Exports', key: 'exports', waits: ['@charts'], waitReasons: { '@charts': need } },
        { kind: 'update', task: task.code, waits: ['@charts', '@exports'] },
        { kind: 'update', task: '@charts', acceptance: 'Pie charts show totals' },
      ], 'Here are the tasks.', need)
      const card = cards(ctx.sparkyDesk.history(project.id), 'proposal')[0]!.card
      expect(card?.kind === 'proposal' && card.rows[1]?.details).toEqual(['Waits: Charts, Exports'])
      expect(ctx.projects.board(project.id)).toHaveLength(1)
      await proposal.decide(true)
      const board = ctx.projects.board(project.id)
      const charts = board.find(each => each.name === 'Charts')!
      const exports = board.find(each => each.name === 'Exports')!
      expect(charts).toMatchObject({ code: expect.any(String), acceptance: 'Pie charts show totals' })
      expect(exports.parents).toEqual([charts.id])
      expect(ctx.projects.task(task.id)?.parents).toEqual([charts.id, exports.id])
    } finally { await ctx.fiber.dispose() }
  })

  it('checks the length of proposal acceptance after trimming outer whitespace', () => {
    const acceptance = 'A'.repeat(4000)
    const proposal = (text: string): string => JSON.stringify([{ kind: 'create', name: 'Menu', acceptance: text }])
    expect(parseProposal(proposal(' ' + acceptance + ' '))).toMatchObject([{ acceptance }])
    expect(() => parseProposal(proposal(acceptance + 'B'))).toThrow('The acceptance is too long. Use at most 4000 characters.')
  })

  it('shows proposed files beside the new task name and saves them on confirmation', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const files = ['src/menu.ts', 'tests/menu.test.ts']
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu', files }])
      const card = cards(ctx.sparkyDesk.history(project.id), 'proposal')[0]?.card
      expect(card).toMatchObject({ rows: [{ label: 'Create Menu `src/menu.ts` `tests/menu.test.ts`' }] })
      await proposal.decide(true)
      expect(ctx.projects.board(project.id).find(task => task.name === 'Menu')?.files).toEqual(files)
    } finally { await ctx.fiber.dispose() }
  })

  it('replaces the task file list when an update proposal is confirmed', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const created = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu', files: ['src/old.ts'] }])
      await created.decide(true)
      const task = ctx.projects.board(project.id).find(task => task.name === 'Menu')!
      const files = ['src/menu.ts']
      const updated = await offer(ctx, project.id, [{ kind: 'update', task: task.code, files }])
      await updated.decide(true)
      expect(ctx.projects.task(task.id)?.files).toEqual(files)
    } finally { await ctx.fiber.dispose() }
  })

  it('shows and saves a file wait for an earlier keyless create', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const files = ['src/menu.ts']
      const proposal = await offer(ctx, project.id, [
        { kind: 'create', name: 'Menu', files },
        { kind: 'create', name: 'Prices', files },
        { kind: 'create', name: 'Checkout' },
      ])
      const card = cards(ctx.sparkyDesk.history(project.id), 'proposal')[0]?.card
      expect(card).toMatchObject({ rows: [{ details: [
        'Create Menu `src/menu.ts`',
        'Create Prices `src/menu.ts`\nWaits for Menu: both change `src/menu.ts`.',
        'Create Checkout',
      ] }] })
      await proposal.decide(true)
      const board = ctx.projects.board(project.id)
      expect(board.find(task => task.name === 'Prices')?.parents).toEqual([board.find(task => task.name === 'Menu')?.id])
      expect(board.find(task => task.name === 'Prices')?.notes?.[0]?.text).toBe('Waits for Menu: both change `src/menu.ts`.')
      expect(board.find(task => task.name === 'Checkout')).toMatchObject({ name: 'Checkout' })
      expect(board.find(task => task.name === 'Checkout')?.parents).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('drops disjoint block order and keeps the dependency stated in the request', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const need = 'The import task needs the schema from Export.'
      const proposal = await offer(ctx, project.id, [
        { kind: 'create', key: 'export', name: 'Export', files: ['export.ts'] },
        { kind: 'create', key: 'docs', name: 'Write docs', files: ['readme.md'], waits: ['@export'] },
        { kind: 'create', name: 'Import', files: ['import.ts'], waits: ['@export', '@docs'],
          waitReasons: { '@export': need, '@docs': 'The import task needs the documentation.' } },
      ], 'Here are the tasks.', `Block 1. Export. Block 2. Write docs and import. ${need}`)
      await proposal.decide(true)
      const board = ctx.projects.board(project.id)
      expect(board.find(task => task.name === 'Write docs')?.parents).toBeUndefined()
      expect(board.find(task => task.name === 'Import')).toMatchObject({
        parents: [board.find(task => task.name === 'Export')!.id],
        notes: [{ text: expect.stringContaining(need) }],
      })
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['Backlog', 'Done'] as const)('checks a file shared with a %s board task', async status => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      const files = ['src/menu.ts']
      const existing = ctx.projects.createTask({ projectId: project.id, name: 'Menu', files, status })
      const need = `Prices needs the result of ${task.code}.`
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Prices', files, waits: [task.code],
        waitReasons: { [task.code!]: need } }], 'Here are the tasks.', need)
      const card = cards(ctx.sparkyDesk.history(project.id), 'proposal')[0]?.card
      expect(card).toMatchObject({ rows: [{ details: [
        `Waits for ${task.code}: the request says “${need}”`,
        ...(status === 'Done' ? [] : [`Waits for ${existing.code}: both change \`src/menu.ts\`.`]),
      ] }] })
      await proposal.decide(true)
      expect(ctx.projects.board(project.id).find(task => task.name === 'Prices')?.parents)
        .toEqual(status === 'Done' ? [task.id] : [task.id, existing.id])
    } finally { await ctx.fiber.dispose() }
  })

  it('skips a file wait that would cycle through a later explicit update', async () => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const files = ['src/menu.ts']
      const existing = ctx.projects.createTask({ projectId: project.id, name: 'Menu', files })
      const proposal = await offer(ctx, project.id, [
        { kind: 'create', key: 'prices', name: 'Prices', files },
        { kind: 'update', task: existing.code, waits: ['@prices'] },
      ])
      await proposal.decide(true)
      const prices = ctx.projects.board(project.id).find(task => task.name === 'Prices')
      expect(prices).toMatchObject({ name: 'Prices' })
      expect(prices?.parents).toBeUndefined()
      expect(ctx.projects.task(existing.id)?.parents).toEqual([prices?.id])
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    { files: 'src/menu.ts', reason: 'Files must be a list of up to 30 paths.' },
    { files: Array.from({ length: 31 }, (_, index) => `src/file-${index}.ts`), reason: 'Files must be a list of up to 30 paths.' },
    { files: [42], reason: 'Each file path must be text.' },
    { files: [' '], reason: 'A file path is blank.' },
    { files: ['a'.repeat(301)], reason: 'A file path is too long. Use at most 300 characters.' },
  ])('refuses malformed proposal files with the reason $reason', ({ files, reason }) => {
    expect(() => parseProposal(JSON.stringify([{ kind: 'create', name: 'Menu', files }]))).toThrow(reason)
    expect(() => parseProposal(JSON.stringify([{ kind: 'update', task: 'TASK-1', files }]))).toThrow(reason)
  })

  const approvalSentence = 'Do not open a pull request: the app opens it when the person approves.'
  const menuCriteria = 'All prices are shown.'
  const menuAcceptance = menuCriteria + '\n\n' + approvalSentence
  const longCriteria = 'A'.repeat(3999) + '.'
  it.each([
    { scenario: 'verbatim proposal acceptance', request: 'Show menu prices.', proposed: menuAcceptance, expected: menuAcceptance },
    { scenario: 'omitted final sentence', request: 'Done when: ' + menuAcceptance, proposed: menuCriteria, expected: menuAcceptance },
    { scenario: 'instructions after the acceptance section', request: 'Done when: ' + menuAcceptance + '\n\nAssign it to the router and make it High priority.', proposed: menuCriteria, expected: menuAcceptance },
    { scenario: 'an adjacent labeled section', request: 'Acceptance criteria:  ' + menuAcceptance + '\nPriority: High', proposed: menuCriteria, expected: menuAcceptance },
    { scenario: 'a Done means label', request: 'Done means:\r\n' + menuCriteria + ' ' + approvalSentence + '  ', proposed: menuCriteria, expected: menuCriteria + ' ' + approvalSentence },
    { scenario: 'acceptance resolved by Sparky', request: 'Acceptance: Same as TASK-3 but also show discounts.\n\n' + approvalSentence, proposed: 'Show all prices and discounts in dollars.', expected: 'Show all prices and discounts in dollars.' },
    { scenario: 'a recovered sentence that exceeds the limit', request: 'Done when: ' + longCriteria + ' ' + approvalSentence, proposed: longCriteria, expected: longCriteria },
  ])('stores acceptance and prompt from a confirmed create proposal with $scenario', async ({ request, proposed, expected }) => {
    const ctx = await core()
    try {
      const { project } = stuck(ctx)
      const prompt = 'Show menu prices. ' + approvalSentence
      const proposal = await offer(ctx, project.id, [{ kind: 'create', name: 'Menu', prompt, acceptance: proposed }],
        undefined, 'Create a task to show menu prices.\n\n' + request)
      await proposal.decide(true)
      const task = ctx.projects.board(project.id).find(each => each.name === 'Menu')
      expect(task?.acceptance).toBe(expected)
      expect(task?.prompt).toBe(prompt)
    } finally { await ctx.fiber.dispose() }
  })

  it('runs one confirmed group through the window handlers and journals who confirmed each action', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Log, { dataDir })
      const { project, task } = stuck(ctx)
      ctx.projects.setFolder(project.id, testCheckout(dataDir))
      const { id: computer, name } = ctx.nodes.self()
      ctx.bots.create({ name: 'Local builder', role: 'builder', runtime: 'echo', model: '', instructions: '' })
      const need = `The menu needs the pricing data from ${task.code}.`
      const proposal = await offer(ctx, project.id, [
        { kind: 'close-cycle', cycle: 1 },
        { kind: 'create', name: 'Menu', prompt: 'Show prices', acceptance: 'All prices shown', waits: [task.code], waitReasons: { [task.code!]: need }, computer },
        { kind: 'create', name: 'Order form', computer },
        { kind: 'update', task: task.code, priority: 'High', prompt: 'Add mobile styling' },
        { kind: 'goal', goal: 'Sell roasted coffee' },
      ], 'Here are the tasks.', need)
      expect(ctx.projects.board(project.id)).toHaveLength(1)
      expect(ctx.projects.project(project.id)?.goal).toBe('Sell beans online.')
      const card = cards(ctx.sparkyDesk.history(project.id), 'proposal')[0]!.card
      expect(card?.kind === 'proposal' && card.rows.map(row => row.label)).toEqual([
        'Close Cycle 1', 'Create 2 tasks on ' + name, 'Change ' + task.code + ' Checkout page', 'Change the project goal',
      ])
      const paired = createApi(ctx, { ...host, local: false, scope: 'act' }).handlers
      expect(() => paired['projects.sparky.decideProposal']!(project.id, proposal.id, true, 'button')).toThrow('Runtime window')
      const accepted = proposal.decide(true, 'voice')
      await expect(proposal.decide(true)).rejects.toThrow('no longer available')
      await accepted
      const board = ctx.projects.board(project.id)
      expect(board).toHaveLength(3)
      expect(board.find(each => each.name === 'Menu')).toMatchObject({ ownerNode: computer, prompt: 'Show prices', acceptance: 'All prices shown', parents: [task.id], cycleId: ctx.projects.currentCycleId(project.id) })
      expect(ctx.projects.task(task.id)).toMatchObject({ priority: 'High', prompt: 'Add mobile styling' })
      expect(ctx.projects.project(project.id)?.goal).toBe('Sell roasted coffee')
      expect(ctx.projects.cycles(project.id)[0]?.closedAt).toBeDefined()
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toContain('Done: Create Menu.')
      const entries = (await ctx.log.query()).entries.filter(entry => entry.event === 'sparky.action')
      expect(entries).toHaveLength(5)
      for (const entry of entries) expect(entry).toMatchObject({ projectId: project.id, by: 'person:window', data: { proposalId: proposal.id, via: 'voice', outcome: 'done' } })
    } finally { await ctx.fiber.dispose() }
  })

  it('cancels or rechecks every action before any call and continues after a failed create', async () => {
    const ctx = await core()
    try {
      const { project, task } = stuck(ctx)
      const canceled = await offer(ctx, project.id, [{ kind: 'goal', goal: 'Canceled' }])
      await canceled.decide(false)
      await expect(canceled.decide(true)).rejects.toThrow('no longer available')
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toBe('Cancelled')

      const stale = await offer(ctx, project.id, [{ kind: 'goal', goal: 'Stale' }, { kind: 'review-again', task: task.code }])
      ctx.projects.record(task.id, { status: 'Backlog' })
      await expect(stale.decide(true)).rejects.toThrow('no longer available')
      expect(ctx.projects.project(project.id)?.goal).toBe('Sell beans online.')

      const failing = await offer(ctx, project.id, [{ kind: 'goal', goal: 'Changed' }, { kind: 'create', name: 'Blocked' }, { kind: 'goal', goal: 'Still changed' }])
      const attempted: unknown[][] = []
      await ctx.sparkyDesk.decideProposal(project.id, failing.id, true, 'button', { kind: 'person' }, (...call) => {
        attempted.push(call)
        if (call[0] === 'tasks.create') throw new Error('Computer unavailable')
      })
      expect(attempted.map(call => call[0])).toEqual(['projects.update', 'tasks.create', 'projects.update'])
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.content).toBe('Done: Change the project goal.\nCould not create Blocked: Computer unavailable\nDone: Change the project goal.')
      expect(ctx.sparkyDesk.history(project.id).at(-1)?.sparkyProposalResult)
        .toEqual({ proposalId: failing.id, outcomes: ['done', 'failed', 'done'] })
    } finally { await ctx.fiber.dispose() }
  })

  it('skips later actions on a task whose start failed and still retries an independent review', async () => {
    const ctx = await core()
    try {
      await ctx.plugin(Log, { dataDir })
      const { project, task: reviewing } = stuck(ctx)
      const parent = ctx.projects.createTask({ projectId: project.id, name: 'Prepare assets', status: 'Done' })
      const waiting = ctx.projects.createTask({
        projectId: project.id, name: 'Use assets', ownerNode: ctx.nodes.self().id, parents: [parent.id],
      })
      const proposal = await offer(ctx, project.id, [
        { kind: 'goal', goal: 'Publish the shop' },
        { kind: 'start', task: waiting.code },
        { kind: 'note', task: waiting.id, note: 'Build started.' },
        { kind: 'review-again', task: reviewing.code },
      ])
      const invoke = vi.fn((method: string, ..._args: unknown[]) => {
        if (method === 'projects.update') ctx.projects.record(parent.id, { status: 'Backlog' })
      })
      await ctx.sparkyDesk.decideProposal(project.id, proposal.id, true, 'button', { kind: 'person' }, invoke)

      expect(invoke.mock.calls).toEqual([
        ['projects.update', project.id, { goal: 'Publish the shop' }],
        ['tasks.reviewAgain', reviewing.id],
      ])
      expect(ctx.sparkyDesk.history(project.id).at(-1)).toMatchObject({
        content: [
          'Done: Change the project goal.',
          `Could not start ${waiting.code} ${waiting.name}: Action 1: ${waiting.code} ${waiting.name} still waits for another task.`,
          `Skipped: Send a note to ${waiting.code} ${waiting.name}. An earlier action on the same task failed.`,
          `Done: Review ${reviewing.code} ${reviewing.name} again.`,
        ].join('\n'),
        sparkyProposalResult: { proposalId: proposal.id, outcomes: ['done', 'failed', 'skipped', 'done'] },
      })
      const { entries } = await ctx.log.query({ projectId: project.id, eventPrefix: 'sparky.action' })
      expect(entries.reverse()).toMatchObject([
        { taskId: null, data: { action: 'projects.update', outcome: 'done' } },
        { taskId: waiting.id, data: { action: 'tasks.start', outcome: 'failed' } },
        { taskId: waiting.id, data: { action: 'tasks.note', outcome: 'skipped' } },
        { taskId: reviewing.id, data: { action: 'tasks.reviewAgain', outcome: 'done' } },
      ])
    } finally { await ctx.fiber.dispose() }
  })
})

it.each([{ reason: 'short of memory' }, { reason: 'too hot', thermalPressure: true as const }])('rechecks linked builder pressure ($reason) for proposals and waiting moves', async ({ reason, thermalPressure }) => {
  const ctx = await core(true)
  const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
  try {
    const { project } = stuck(ctx)
    const studio = { id: 'studio', name: 'Studio', url: 'http://studio', state: 'online' as const, linkedAt: 0, queued: [], pressure: true, ...(thermalPressure ? { thermalPressure } : {}) }
    const mini = { id: 'mini', name: 'Mini', url: 'http://mini', state: 'online' as const, linkedAt: 0, queued: [], pressure: false }
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([studio, mini])
    vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method) => method === 'projects.folderReady')
    const announced = [
      { nodeId: studio.id, name: studio.name, busy: 0, agents: [
        { id: 'local', name: 'Local builder', role: 'builder', runtime: 'ollama' },
      ] },
      { nodeId: mini.id, name: mini.name, busy: 0, agents: [
        { id: 'named', name: 'Cloud Reviewer', role: 'builder', runtime: 'echo' },
        { id: 'reviewer', name: 'Cloud specialist', role: 'reviewer', runtime: 'echo' },
        { id: 'full', name: 'Full only', role: 'builder', runtime: 'grok', accessLevels: ['full'] },
        { id: 'builder', name: 'Cloud builder', role: 'builder', runtime: 'echo' },
      ] },
    ] as ReturnType<Roster['list']>
    const roster = vi.spyOn(ctx.roster, 'list').mockReturnValue(announced)
    const check = (agent: string) => checkActions(project, ctx.projects.board(project.id), assignments(ctx, project),
      [{ kind: 'create', name: 'New build', agent }])[0]
    for (const agent of ['local', 'named', 'reviewer']) {
      expect(check(agent)?.call).toMatchObject(['tasks.create', { ownerNode: mini.id, agentId: 'builder' }])
    }
    expect(check('local')?.assignmentReason).toContain(`Studio is ${reason}`)

    const waiting = ['One', 'Two'].map(name => ctx.projects.createTask({
      projectId: project.id, name, ownerNode: studio.id, agentId: 'local', pin: name === 'One', status: 'In progress',
    }))
    for (const task of waiting) {
      ctx.oplog.write('project:' + project.id, 'task', task.id, { dispatchState: 'queued' })
    }
    const waits = await api.handlers['tasks.buildWaits']!(project.id)
    for (const task of waiting) {
      expect(waits).toMatchObject({ [task.id]: {
        notice: `Studio has no build slots available because it is ${reason}.`,
        move: { ownerNode: mini.id, agentId: 'builder' },
      } })
    }
    await api.handlers['tasks.moveWaitingBuild']!(waiting[0]!.id, mini.id, 'builder')
    expect(ctx.projects.task(waiting[0]!.id)).toMatchObject({ ownerNode: mini.id, agentId: 'builder', dispatchState: 'queued' })

    ctx.projects.createTask({ projectId: project.id, name: 'Building', ownerNode: mini.id, agentId: 'builder', status: 'In progress' })
    expect(() => api.handlers['tasks.moveWaitingBuild']!(waiting[1]!.id, mini.id, 'builder')).toThrow('This move is no longer available')
    roster.mockReturnValue(announced.map(node => node.nodeId === mini.id
      ? { ...node, agents: node.agents.filter(agent => agent.id === 'full') } : node))
    expect(await api.handlers['tasks.buildWaits']!(project.id)).toMatchObject({ [waiting[1]!.id]: { move: undefined } })

    studio.pressure = false
    delete studio.thermalPressure
    expect(await api.handlers['tasks.buildWaits']!(project.id)).toEqual({})
    ctx.oplog.write('project:' + project.id, 'task', waiting[1]!.id, { status: 'Done', dispatchState: null })
    expect(check('local')?.call).toMatchObject(['tasks.create', { ownerNode: studio.id, agentId: 'local' }])
  } finally { api.dispose(); await ctx.fiber.dispose() }
})
