import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { currentCapture } from '../src/shared/review-criterion-evidence'
import { folderDeliveryApprovalRevision } from '../src/shared/review'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as os from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PullRequests } from '../src/main/core/ship'
import operationsRoutine from '../docs/desks/operations-routine.json'
import { createApi } from '../src/main/api'
import { linkGrants } from '../src/main/link-permission'
import { readDesk } from '../src/shared/desks'
import { DEFAULT_CLEANUP_GRACE_HOURS } from '../src/shared/contract'
import type { ReviewRecord, RouteClass, Task, WorkState } from '../src/shared/contract'
import type { BoardColumn } from '../src/shared/board-columns'
import { TASK_LEASE, TASK_LEASE_TAKEOVER_MS } from '../src/shared/routing'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { Coordinator } from '../src/main/core/coordinator'
import { Roster } from '../src/main/core/roster'
import { Projects } from '../src/main/core/projects'
import { ProjectChat, projectChatId } from '../src/main/core/project-chat'
import { Engine } from '../src/main/core/engine'
import { Log } from '../src/main/core/log'
import { Knowledge } from '../src/main/core/knowledge'
import { knowledgeRouteClass } from '../src/main/core/knowledge-privacy'
import type { EngineTurn } from '../src/main/core/engine'
import { Health } from '../src/main/core/health'
import { field } from '../src/main/core/json'
import { waitingNotice } from '../src/main/notices'
import { projectWithCheckout, sharedData, testCheckout } from './shared-data'
import type { BotRuntime, EngineRoute, RuntimeChatRequest, RuntimeChunk } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Work, builderCapacity, readPlan, reviewPrompt, reviewSource, workContext, type WorkConfig } from '../src/main/core/work'
import { contextSize } from '../src/main/core/context-budget'
import { AutoUpdate, VERIFIED_MAIN_MERGE, verifiedMergeTree } from '../src/main/core/auto-update'
import { cannotRunCommands, COMMAND_REFUSAL_MS } from '../src/shared/command-status'
import { cardActivity } from '../src/shared/activity'
import { sparkyStatus, statusText } from '../src/shared/sparky-status'
import { needsYou } from '../src/shared/needs-you'
import { repairStepOf, selfRepairTotals } from '../src/shared/self-repair'
import { Scheduler } from '../src/main/core/scheduler'
import { Repair } from '../src/main/core/repair'
import { reviewedTree } from '../src/main/core/reviewer-merge'
import * as mergeOperations from '../src/main/core/reviewer-merge'
import type { MergeTrainCandidate, MergeTrainCheck } from '../src/main/core/merge-group'
import { BASE_PROBE_MS, MERGE_BASE_MOVED, MERGE_BASE_MOVED_STOP, NETWORK_RETRY_MS, reviewExit } from '../src/shared/review-exits'
import { mergeBaseMessage, type MergeBaseResult } from '../src/main/core/git'
import * as gitOperations from '../src/main/core/git'
import { journalPerformance } from '../src/main/core/perf'
import * as subscriptions from '../src/main/plugins/runtime-subscriptions'
import * as session from '../src/main/plugins/runtime-session'
import * as ollama from '../src/main/plugins/runtime-ollama'
import { Desks } from '../src/main/plugins/desks'
import { SeatToolScope } from '../src/main/plugins/tool-plugins/seat'
import { CODEX } from '../src/main/plugins/runtime-subscriptions/vendors'
import { checkLine } from '../src/main/core/check-line'
import { WORK_FOLDER_WAIT, WORK_TMP, WorkFolderUnavailable } from '../src/main/core/work-folder'
import { currentTaskStep, tempRoot } from '../src/main/core/run-temp'

vi.mock(import('node:fs/promises'), { spy: true })


// Real Git subprocesses share CPU with other checks. Let polling finish before
// Vitest tears down the context and removes its files.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 })
const workTimeout = 30_000

it('checks the merge queue from one snapshot without looking up every task', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Busy board' })
    ctx.oplog.writeBatch('project:' + project.id, Array.from({ length: 850 }, (_, index) => ({
      entity: 'task', id: 'waiting-' + index, fields: { name: 'Waiting ' + index, status: index % 2 ? 'Backlog' : 'Review', createdAt: index + 1 },
    })))
    await ctx.work.reviewTasks()
    const snapshot = vi.spyOn(ctx.projects, 'boardSnapshot')
    const board = vi.spyOn(ctx.projects, 'board')
    const task = vi.spyOn(ctx.projects, 'task')
    const current = vi.spyOn(ctx.projects, 'currentBoardTask')
    expect(await ctx.work['lookAtMerges']()).toBe(0)
    expect(snapshot).toHaveBeenCalledOnce()
    expect(board).not.toHaveBeenCalled()
    expect(task).not.toHaveBeenCalled()
    expect(current).not.toHaveBeenCalled()
  } finally { await ctx.fiber.dispose() }
})

let temp: string
let dataDir: string
let commandReports: (request: RuntimeChatRequest) => RuntimeChunk[]
let reply: (request: RuntimeChatRequest) => AsyncGenerator<string>

beforeEach(() => {
  temp = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-agent-work-')))
  dataDir = join(temp, 'data')
  mkdirSync(dataDir)
  commandReports = () => []
  reply = async function* (request) {
    yield `Done: ${request.messages.at(-1)?.content.split('\n').find(line => line.startsWith('Your task:')) ?? ''}`
  }
})

afterEach(() => {
  rmSync(temp, { recursive: true, force: true })
})

/** A runtime whose answers the test sets through `reply`. */
const fake: BotRuntime = {
  id: 'fake',
  worksInFolders: true,
  reportsCommandDenials: true,
  status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    for (const report of commandReports(request)) yield report
    for await (const delta of reply(request)) yield { type: 'text', delta }
  },
}

async function core(pullRequests?: PullRequests, github: (args: string[]) => Promise<string> = async () => { throw new Error('Fake GitHub: unexpected call') }, options?: Pick<WorkConfig, 'builderSpacingMs' | 'connectionRetryMs' | 'githubAccessRetryMs' | 'mergeTurnStore' | 'trainAdvance'>, log = false, folder = dataDir): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: folder })
  await ctx.plugin(Bots, { dataDir: folder })
  await ctx.plugin(Chats, { dataDir: folder })
  await sharedData(ctx, folder)
  await ctx.plugin(Projects, { dataDir: folder })
  if (log) await ctx.plugin(Log, { dataDir: folder })
  await ctx.plugin(Work, { dataDir: folder, pullRequests, ...(options ?? { builderSpacingMs: 0 }), github })
  // Keep background access probes out of the task runtime streams controlled by these tests.
  vi.spyOn(ctx.work, 'checkAgentAccess').mockImplementation(() => {})
  if (options === undefined) ctx.work.setBuilderLimit(8)
  ctx.effect(() => ctx.runtimes.add(fake))
  return ctx
}

function pinOwnedFixtures(left: Context, right: Context): void {
  for (const [host, peer] of [[left, right], [right, left]] as const) {
    const peerId = peer.nodes.self().id
    writeFileSync(join(host.db.dataDir!, 'devices.json'), JSON.stringify([{ nodeId: peerId, key: peer.nodes.key!.jwk }]))
    vi.spyOn(host.nodes, 'takesOplogCheckpointsFrom').mockImplementation(id => id === peerId)
  }
}

const until = async (check: () => boolean): Promise<void> => {
  await expect.poll(check, { timeout: workTimeout }).toBe(true)
}

function setup(ctx: Context, checkout = true): { scout: string; task: (name: string, prompt?: string) => Task } {
  const scout = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: 'fake', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch day', goal: 'Open on Friday.' })
  if (checkout) ctx.projects.setFolder(project.id, testCheckout(dataDir))
  return { scout: scout.id, task: (name, prompt = '') => ctx.projects.createTask({ projectId: project.id, name, prompt, agentId: scout.id }) }
}

it.each([false, true])('attaches browser screenshots to Review and detects a stale fix (%s)', async changedAfterCheck => {
  const ctx = await core()
  try {
    await ctx.plugin(Engine, { dataDir })
    vi.spyOn(ctx.engine, 'serves').mockReturnValue(true)
    const task = setup(ctx).task('Fix the greeting on the page')
    const png = (color: number) => {
      const data = Buffer.alloc(25)
      Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex').copy(data)
      data[24] = color
      return data
    }
    vi.spyOn(ctx.engine, 'turn').mockImplementation(async turn => {
      if (typeof turn.preview !== 'object') throw new Error('The build did not receive the browser evidence collector.')
      const page = join(turn.folder, 'index.html')
      const evidence = turn.preview
      const check = { action: 'check', selector: '#greeting', expected: 'Hello' } as const
      const initial = await evidence.tree()
      expect(() => evidence.record({ ...check, phase: 'before' },
        { path: '/index.html', tree: 'changed', matches: false, png: png(0) })).toThrow('original worktree')
      evidence.record({ ...check, phase: 'before' }, { path: '/index.html', tree: initial, matches: false, png: png(0) })
      writeFileSync(page, '<main id="greeting">Hello</main>')
      const fixed = await evidence.tree()
      expect(() => evidence.record({ ...check, expected: 'Different', phase: 'after' },
        { path: '/index.html', tree: fixed, matches: true, png: png(1) })).toThrow('same page, selector and expected text')
      evidence.record(evidence.afterCheck(), { path: '/index.html', tree: fixed, matches: true, png: png(1) })
      if (changedAfterCheck) writeFileSync(page, '<main id="greeting">Goodbye</main>')
      turn.onText('Updated the greeting.')
      return { outcome: { kind: 'completed' }, tools: [] }
    })
    ctx.work.start(task.id)
    await until(() => ctx.projects.task(task.id)?.status === 'Review')
    const reviewed = ctx.projects.task(task.id)!
    const captures = reviewed.proof?.filter(line => line.label.startsWith('Browser')) ?? []
    expect(captures).toHaveLength(2)
    const { runId, attemptId, runNumber } = reviewed.attempt!
    const capture = { taskId: task.id, runId, attemptId, runNumber, computer: ctx.nodes.self().id }
    const initial = captures[0]!
    const fixed = captures[1]!
    expect(initial).toMatchObject({ label: 'Browser before fix', status: 'passed', capture: { ...capture, browserPhase: 'before' } })
    expect(fixed).toMatchObject({ label: 'Browser after fix', status: changedAfterCheck ? 'failed' : 'passed', capture: { ...capture, browserPhase: 'after' } })
    expect(fixed.tree === undefined).toBe(changedAfterCheck)
    expect(initial.image?.id).not.toBe(fixed.image?.id)
    expect(readFileSync(join(dataDir, 'proof-images', initial.image!.name))).toEqual(png(0))
    expect(readFileSync(join(dataDir, 'proof-images', fixed.image!.name))).toEqual(png(1))
    expect(currentCapture(reviewed, initial.image!.id)).toBeUndefined()
    expect(currentCapture(reviewed, fixed.image!.id)).toBe(changedAfterCheck ? undefined : fixed)
    expect(currentCapture({ ...reviewed, ownerNode: 'new-owner' }, fixed.image!.id)).toBeUndefined()
    expect(currentCapture({ ...reviewed, reviewTree: 'new-tree' }, fixed.image!.id)).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})

describe('knowledge placeholder writes', () => {
  const contact = 'quasar-contact@example.test'
  const token = '[EMAIL_1]'
  let ctx: Context
  let restoreMocks: () => void

  beforeEach(async () => {
    ctx = await core()
    await ctx.plugin(Knowledge, { dir: join(temp, 'knowledge') })
    await ctx.plugin(ProjectChat)
    const note = ctx.knowledge.write('global', { title: 'Quasar contact', body: 'The Quasar contact is ' + contact })
    ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')
    const status = await fake.status()
    const online = vi.spyOn(fake, 'status').mockResolvedValue({ ...status, local: false, routeClass: 'own-vendor' })
    restoreMocks = () => online.mockRestore()
  })

  afterEach(async () => {
    restoreMocks?.()
    await ctx.fiber.dispose()
  })

  it.each([true, false])('holds the build before review after a placeholder write (checkout: %s)', async checkout => {
    const item = setup(ctx, checkout).task('Update Quasar contact')
    ctx.projects.update(item.projectId, { sanitizeKnowledge: true })
    if (!checkout) {
      const folder = join(temp, 'plain')
      mkdirSync(folder)
      ctx.projects.setFolder(item.projectId, folder)
    }
    let draft = ''
    reply = async function* (request) {
      expect(request.messages.at(-1)?.content).toContain('The Quasar contact is ' + token)
      expect(request.messages.at(-1)?.content).toContain('Keep them out of files.')
      draft = join(request.workspace!.folder, 'contact.txt')
      writeFileSync(draft, token)
      if (!checkout) throw new Error('The runtime stopped after editing.')
      yield 'Updated the contact file.'
    }
    ctx.work.start(item.id)
    await until(() => draft !== '' && ctx.work.states().length === 0)

    const finished = ctx.projects.task(item.id)
    expect(finished).toMatchObject({
      status: 'Backlog', dispatchState: 'held',
      error: expect.stringContaining('wrote knowledge placeholders into "contact.txt"'),
    })
    expect(finished?.error).not.toContain(contact)
    expect(readFileSync(draft, 'utf8')).toBe(token)
    expect(ctx.projectChat.history(item.projectId).filter(message => message.content === 'Personal values masked: 1')).toHaveLength(1)
  })

  it('warns about a changed oversized file without holding the build', async () => {
    const item = setup(ctx, false).task('Update Quasar contact')
    ctx.projects.update(item.projectId, { sanitizeKnowledge: true })
    const folder = join(temp, 'plain')
    mkdirSync(folder)
    ctx.projects.setFolder(item.projectId, folder)
    const say = vi.spyOn(ctx.work as unknown as { say(task: Task, notice: string): void }, 'say')
    reply = async function* (request) {
      const file = await fsPromises.open(join(request.workspace!.folder, 'large.bin'), 'w')
      try { await file.truncate(4 * 1024 * 1024 + 1) } finally { await file.close() }
      yield 'Updated a file.'
    }

    ctx.work.start(item.id)
    await until(() => ctx.projects.task(item.id)?.status === 'Review')
    expect(say).toHaveBeenCalledWith(expect.objectContaining({ id: item.id }),
      expect.stringContaining('could not check every changed workspace file'))
  })

  it.each([false, true])('reports the write in a folder chat (engine: %s)', async useEngine => {
    const { scout, task } = setup(ctx, false)
    const projectId = task('Project fixture').projectId
    const chatId = projectChatId(projectId, scout)
    const folder = join(temp, 'chat-folder')
    mkdirSync(folder)
    await ctx.chats.setFolder(chatId, folder)
    const draft = join(folder, 'contact.txt')
    const text = 'The contact is ' + token
    const past = 'The contact used to be ' + contact
    let first = true
    let previousPolicy: string | undefined
    if (useEngine) {
      await ctx.plugin(Engine, { dataDir })
      vi.spyOn(ctx.engine, 'serves').mockReturnValue(true)
      vi.spyOn(ctx.engine, 'turn').mockImplementation(async turn => {
        if (first) {
          expect(turn.persona).toContain(contact)
          previousPolicy = turn.knowledgePolicy
          turn.onText(past)
          return { outcome: { kind: 'completed' }, tools: [] }
        }
        expect(turn.persona).toContain('The Quasar contact is ' + token)
        expect(turn.persona).not.toContain(contact)
        expect(turn.earlier).not.toContain(past)
        expect(turn.knowledgePolicy).toMatch(/^sanitized:/)
        expect(turn.knowledgePolicy).not.toBe(previousPolicy)
        writeFileSync(draft, token)
        turn.onText(text)
        throw new Error('The runtime stopped after editing.')
      })
    } else {
      reply = async function* (request) {
        if (first) {
          expect(request.bot.instructions).toContain(contact)
          yield past
          return
        }
        expect(request.bot.instructions).toContain('The Quasar contact is ' + token)
        expect(request.bot.instructions).not.toContain(contact)
        expect(request.messages.filter(message => message.role === 'assistant')).toEqual([])
        writeFileSync(draft, token)
        yield text
      }
    }
    const events = vi.fn()
    ctx.on('turn/event', events)
    ctx.projectChat.send(projectId, 'What is the current Quasar contact?', scout)
    await until(() => ctx.chats.history(chatId).at(-1)?.content === past && !ctx.chats.answeringIn(id => id === chatId))
    first = false
    ctx.projects.update(projectId, { sanitizeKnowledge: true })
    const { turnId } = ctx.projectChat.send(projectId, 'Look up the Quasar contact.', scout)
    await until(() => ctx.chats.history(chatId).length === 4)
    const message = ctx.chats.history(chatId).at(-1)
    expect(message?.content.split('\n\n')).toEqual([
      'The contact is ' + contact, expect.stringContaining('wrote knowledge placeholders into "contact.txt"'), 'Personal values masked: 1',
    ])
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'turn/done', turnId, message }))
    expect(readFileSync(draft, 'utf8')).toBe(token)
  })

  it.each([false, true])('uses the fail-closed route for continued project chats (engine: %s)', async useEngine => {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Route fixture' })
    const runtime: BotRuntime = {
      ...fake, id: 'privacy-chat', chatOnly: !useEngine,
      status: async () => ({ ...await fake.status(), id: 'privacy-chat', providerRouteClasses: { vendor: 'own-vendor' } }),
    }
    ctx.effect(() => ctx.runtimes.add(runtime))
    const bot = ctx.bots.create({ name: 'Scout', role: 'researcher', runtime: runtime.id, model: 'vendor/model', instructions: '' })
    const chatId = projectChatId(project.id, bot.id)
    const open = 'Quasar uses a rehearsal channel.'
    const past = 'From the old brief: ' + contact
    ctx.knowledge.write('project:' + project.id, { title: 'Quasar procedure', body: open })
    const sent: Array<{ brief: string; history: string; route?: EngineRoute }> = []
    if (useEngine) {
      const folder = join(temp, 'chat-folder')
      mkdirSync(folder)
      await ctx.chats.setFolder(chatId, folder)
      await ctx.plugin(Engine, { dataDir })
      vi.spyOn(ctx.engine, 'serves').mockReturnValue(true)
      vi.spyOn(ctx.engine, 'turn').mockImplementation(async turn => {
        sent.push({ brief: turn.persona, history: turn.earlier ?? '', route: turn.route })
        turn.onText(sent.length === 1 ? past : 'Checked.')
        return { outcome: { kind: 'completed' }, tools: [] }
      })
    } else {
      reply = async function* (request) {
        sent.push({ brief: request.bot.instructions, history: request.messages.map(message => message.content).join('\n') })
        yield sent.length === 1 ? past : 'Checked.'
      }
    }
    const ask = async (count: number) => {
      ctx.projectChat.send(project.id, 'What is the Quasar procedure and contact?', bot.id)
      await until(() => ctx.chats.history(chatId).length === count * 2 && !ctx.chats.answeringIn(id => id === chatId))
      return sent[count - 1]!
    }
    expect((await ask(1)).brief).toContain(contact)
    ctx.bots.update(bot.id, { model: 'retired/model' })
    ctx.projects.update(project.id, { sanitizeKnowledge: true })
    const unknown = await ask(2)
    expect(unknown.brief).toContain(open)
    expect(unknown.brief + unknown.history).not.toContain(contact)
    expect(unknown.brief).not.toContain(token)
    expect(ctx.chats.history(chatId).at(-1)?.content).toBe('Checked.\n\nPersonal values masked: 0')

    const explicit: EngineRoute = {
      id: runtime.id, routeClass: 'own-vendor', model: 'vendor/model', label: 'Fixture',
      baseURL: 'http://127.0.0.1.invalid', apiKey: 'fixture', contextWindow: 32_000, maxTokens: 1000,
    }
    runtime.route = async () => explicit
    const pinned = await ask(3)
    expect(pinned.brief).toContain('The Quasar contact is ' + token)
    expect(pinned.brief + pinned.history).not.toContain(contact)
    if (useEngine) expect(pinned.route).toBe(explicit)
    expect(ctx.chats.history(chatId).at(-1)?.content).toBe('Checked.\n\nPersonal values masked: 1')
  })
})

it('changes the work folder while idle and resumes a held build when its disk returns', async () => {
  const ctx = await core()
  const disk = join(temp, 'External disk')
  const parked = join(temp, 'Unplugged disk')
  mkdirSync(disk)
  let builds = 0
  let release!: () => void
  const running = new Promise<void>(resolve => { release = resolve })
  reply = async function* () {
    if (++builds === 1) await running
    yield 'Finished.'
  }
  try {
    const { task } = setup(ctx)
    const first = task('Already working')
    ctx.work.start(first.id)
    await until(() => builds === 1)
    const firstPath = ctx.projects.task(first.id)?.worktree
    expect(firstPath).toBe(join(temp, 'data-worktrees', first.projectId, first.id))
    expect(() => ctx.work.setWorkFolder(disk)).toThrow('work to finish')
    release()
    await until(() => ctx.work.states().length === 0)
    ctx.work.setWorkFolder(disk)
    expect(await ctx.work.mergeCheckComputer(first.projectId, false)).toMatchObject({ id: ctx.nodes.self().id })

    renameSync(disk, parked)
    mkdirSync(disk)
    const second = task('Wait for its disk')
    ctx.work.start(second.id)
    await until(() => ctx.work.states().some(run => run.taskId === second.id && run.activity === WORK_FOLDER_WAIT))
    expect(ctx.work.builderStatus()).toMatchObject({ running: 0, queued: 1, limit: 0, hold: { kind: 'work-folder' } })
    expect(ctx.projects.task(second.id)?.worktree).toBeUndefined()
    expect(builds).toBe(1)
    expect(await ctx.work.mergeCheckComputer(second.projectId, false)).toBeUndefined()
    expect(existsSync(join(disk, 'data-worktrees'))).toBe(false)

    rmSync(disk, { recursive: true })
    renameSync(parked, disk)
    await until(() => ctx.projects.task(second.id)?.status === 'Review')
    expect(ctx.projects.task(second.id)?.worktree).toBe(join(disk, 'data-worktrees', second.projectId, second.id))
    expect(ctx.projects.task(first.id)?.worktree).toBe(firstPath)
    expect(builds).toBe(2)
  } finally {
    release()
    await ctx.fiber.dispose()
  }
})

it.each(['Done', 'deleted'] as const)('removes a task’s temporary folders when the task is %s, the one a step uses once the step ends', async end => {
  const ctx = await core()
  const disk = join(temp, 'Work disk')
  mkdirSync(disk)
  try {
    const { task } = setup(ctx, false)
    const item = task('Remove my temporary folders')
    const open = ctx.work.workFolder.taskTmp(task('Still open').id)
    const previous = ctx.work.workFolder.taskTmp(item.id)
    ctx.work.setWorkFolder(disk)
    const selected = ctx.work.workFolder.taskTmp(item.id)
    expect(dirname(selected)).toBe(join(disk, WORK_TMP))
    for (const folder of [previous, selected]) mkdirSync(join(folder, 'leftover'))
    let step: string | undefined
    await ctx.work['inTaskStep'](item.id, 'build', async () => {
      step = tempRoot()
      expect(dirname(step)).toBe(selected)
      if (end === 'Done') ctx.projects.record(item.id, { status: 'Done' })
      else ctx.projects.removeTask(item.id)
      // The earlier work folder's goes at once; the one the step uses waits for the step.
      expect(existsSync(previous)).toBe(false)
      expect(existsSync(step)).toBe(true)
    })
    await until(() => !existsSync(selected))
    expect(existsSync(open)).toBe(true)
    await until(() => readdirSync(join(disk, WORK_TMP)).length === 0)
  } finally { await ctx.fiber.dispose() }
})

it('waits for the work disk in a review, a merge check for another computer and planning instead of failing them', async () => {
  const ctx = await core()
  const disk = join(temp, 'Work disk')
  const parked = join(temp, 'Unplugged disk')
  mkdirSync(disk)
  const proof = { checks: [{ command: 'npm test', executedCommand: 'npm test', exitCode: 0, testTotals: 'Tests  1 passed', tree: 'tree' }] }
  let finish!: (result: typeof proof | false) => void
  const running = new Promise<typeof proof | false>(resolve => { finish = resolve })
  try {
    ctx.work.setWorkFolder(disk)
    const { scout, task } = setup(ctx)
    // A merge check for another computer that started before the disk went runs on, and is not reported failed.
    const checked = task('Check while the disk goes')
    const peer = 'other-computer'
    ctx.projects.setMerger(checked.projectId, { nodeId: peer, agentId: scout, name: 'Merger' })
    ctx.projects.record(checked.id, { status: 'Review', dispatchState: 'awaiting_merge', approvedHead: 'head', pushRepo: 'test/repo' })
    const origin = vi.spyOn(gitOperations, 'git').mockResolvedValueOnce({ code: 0, stdout: 'https://github.com/test/repo.git', stderr: '' })
    const check = vi.spyOn(mergeOperations, 'checkPeerMerge').mockReturnValueOnce(running)
    const input = { base: 'base', head: 'head', tree: 'tree', full: false, executionProof: true } as const
    expect(ctx.work.peerMergeCheck(peer, checked.id, 'check', Date.now() + 60_000, input)).toBe('running')
    await until(() => check.mock.calls.length === 1)
    origin.mockRestore()
    check.mockRestore()
    renameSync(disk, parked)
    expect(ctx.work.peerMergeCheck(peer, checked.id, 'check', Date.now() + 60_000)).toBe('running')
    finish(proof)
    await until(() => ctx.work.peerMergeCheck(peer, checked.id, 'check', Date.now() + 60_000) === proof)
    // A new one waits: this computer declines it until the disk is back, so the other computer checks elsewhere.
    expect(ctx.work.peerMergeCheck(peer, checked.id, 'another check', Date.now() + 60_000, input)).toBeUndefined()

    // Planning asks the agent without a workspace: it needs no work disk.
    const planner = ctx.bots.get(scout)!
    const planned = task('Plan without the disk')
    reply = async function* () { yield '{"steps":[]}' }
    expect(await ctx.work['ask'](planner, 'Plan this.', new AbortController().signal, undefined, undefined, undefined, undefined, undefined,
      planned.id, undefined, undefined, 'planning')).toBe('{"steps":[]}')

    // Nothing was made where the disk was mounted.
    expect(existsSync(disk)).toBe(false)

    // A review of this computer's task waits for the disk, and goes on once it is back.
    const reviewed = task('Review without the disk')
    const reviewer = ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: 'fake', model: '', instructions: '' })
    const self = ctx.nodes.self()
    ctx.projects.setReview(reviewed.projectId, 'reviewer')
    const current = ctx.projects.record(reviewed.id, { status: 'Review', reviewAttempt: 'unplugged-review' })
    vi.spyOn(ctx.work, 'reviewAnswer').mockResolvedValue('Looks good.\nVERDICT: approve')
    ctx.projects.createReview({ id: 'unplugged-review', projectId: reviewed.projectId, taskId: reviewed.id, round: 1,
      agentId: reviewer.id, agentName: reviewer.name, nodeId: self.id, nodeName: self.name, source: reviewSource(current),
      prompt: 'Review', state: 'queued', note: '', createdAt: Date.now() })
    await ctx.work.reviewTasks()
    await until(() => ctx.work.states().some(run => run.phase === 'review' && run.taskId === 'unplugged-review' && run.activity === WORK_FOLDER_WAIT))
    const record = () => ctx.projects.reviews(reviewed.projectId).find(review => review.id === 'unplugged-review')
    expect(record()?.state).toBe('queued')
    expect(existsSync(disk)).toBe(false)
    renameSync(parked, disk)
    await until(() => record()?.state === 'approved')

  } finally {
    finish(false)
    await ctx.fiber.dispose()
  }
})

it('starts a review pass outside the task step whose change set it going', async () => {
  const ctx = await core()
  try {
    const { task } = setup(ctx, false)
    const item = task('Working in a step')
    const other = task('Changed by the step')
    const seen: unknown[] = []
    vi.spyOn(ctx.work as unknown as { reviewPass: () => Promise<void> }, 'reviewPass').mockImplementation(async () => { seen.push(currentTaskStep()) })
    await ctx.work['inTaskStep'](item.id, 'build', async () => {
      tempRoot()
      ctx.projects.record(other.id, { result: 'Changed in the step' })
      // As a board change, a finished step or a timer does: set going, not waited for.
      void ctx.work.reviewTasks()
      await until(() => seen.length > 0)
    })
    expect(seen.every(step => step === undefined)).toBe(true)
  } finally { await ctx.fiber.dispose() }
})

it('keeps a workflow approval while the work disk is missing, and checks it again once the disk is back', async () => {
  const ctx = await core()
  const disk = join(temp, 'Work disk')
  const parked = join(temp, 'Unplugged disk')
  mkdirSync(disk)
  try {
    ctx.work.setWorkFolder(disk)
    const repo = join(temp, 'repo')
    mkdirSync(repo)
    const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'file.txt'), 'reviewed\n')
    git('add', '.')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Reviewed work')
    const { task, finishReview } = workflowSubmission(ctx)
    ctx.projects.record(task.id, { worktree: repo, branch: 'main' })
    const tree = await reviewedTree(repo)
    ctx.projects.record(task.id, { reviewTree: tree })
    expect((await finishReview()).reviewApproval).toMatchObject({ tree })
    renameSync(disk, parked)
    await expect(ctx.work['requireWorkflowReview'](ctx.projects.task(task.id)!)).rejects.toThrow(WorkFolderUnavailable)
    expect(ctx.projects.task(task.id)!.reviewApproval).toMatchObject({ tree })
    renameSync(parked, disk)
    await expect(ctx.work['requireWorkflowReview'](ctx.projects.task(task.id)!)).resolves.toBeUndefined()
    expect(ctx.projects.task(task.id)!.reviewApproval).toMatchObject({ tree })
  } finally { await ctx.fiber.dispose() }
})

it('writes the owner lease on start and renews it every minute until the task stops', async () => {
  const ctx = await core()
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  reply = async function* (request) {
    if (!request.signal.aborted) {
      await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
    }
  }
  try {
    const { task } = setup(ctx)
    const item = task('Keep working')
    const backlog = task('Still in Backlog')
    const scope = `project:${item.projectId}`
    const lease = (id: string) => ctx.oplog.get(scope, 'task', id, TASK_LEASE)?.[TASK_LEASE]
    const started = Date.now()
    ctx.work.start(item.id)
    expect(lease(item.id)).toEqual({
      ownerNode: ctx.nodes.self().id, counter: item.ownerCounter, renewedAt: started, expiresAt: started + 120_000,
    })
    expect(lease(backlog.id)).toBeUndefined()

    for (const elapsed of [60_000, 120_000]) {
      await vi.advanceTimersByTimeAsync(59_999)
      expect(lease(item.id)).toMatchObject({ renewedAt: started + elapsed - 60_000 })
      await vi.advanceTimersByTimeAsync(1)
      expect(lease(item.id)).toMatchObject({ counter: item.ownerCounter, renewedAt: started + elapsed, expiresAt: started + elapsed + 120_000 })
    }
    ctx.work.stop(item.id)
    await until(() => ctx.projects.task(item.id)?.status === 'Backlog')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(lease(item.id)).toMatchObject({ renewedAt: started + 120_000 })
    expect(lease(backlog.id)).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('refuses offline writes after transfer and stops the former owner when it receives the claim', async () => {
  const ctx = await core()
  const remoteDir = join(dataDir, 'new-owner')
  mkdirSync(remoteDir)
  const remote = await core(undefined, undefined, undefined, false, remoteDir)
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  let signal: AbortSignal | undefined
  reply = async function* (request) {
    signal = request.signal
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
    yield 'Result from the former owner.'
  }
  try {
    pinOwnedFixtures(ctx, remote)
    const { task } = setup(ctx)
    const item = task('Transfer my work')
    const scope = `project:${item.projectId}`
    remote.projects.adopt(ctx.projects.project(item.projectId)!)
    const started = Date.now()
    ctx.work.start(item.id)
    await until(() => signal !== undefined)
    ctx.projects.record(item.id, { result: 'A shared write before transfer.' })
    remote.oplog.apply(scope, ctx.oplog.since(scope, remote.oplog.vector(scope)))
    expect(remote.projects.task(item.id)?.ownerCounter).toBe(1)
    const initialLease = remote.oplog.get(scope, 'task', item.id, TASK_LEASE)?.[TASK_LEASE]
    expect(initialLease).toMatchObject({ ownerNode: ctx.nodes.self().id, counter: 1 })

    const next = remote.nodes.self()
    const assignment = { ownerNode: next.id, ownerName: next.name }
    const beforeGrant = remote.oplog.vector(scope)
    expect(remote.projects.reassign(item.id, assignment)).toMatchObject({ ownerNode: ctx.nodes.self().id, ownerCounter: 1 })
    expect(remote.oplog.vector(scope)).toEqual(beforeGrant)
    ctx.oplog.write(scope, 'project', item.projectId, { routingOrder: [next.id] }, 'window')
    remote.oplog.apply(scope, ctx.oplog.since(scope, remote.oplog.vector(scope)))
    remote.projects.reassign(item.id, assignment)
    expect(remote.projects.task(item.id)?.ownerCounter).toBe(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(ctx.oplog.get(scope, 'task', item.id, TASK_LEASE)?.[TASK_LEASE]).toMatchObject({ counter: 1, renewedAt: started + 60_000 })
    ctx.projects.record(item.id, { result: 'An offline write.' })
    const later = task('Created while offline')
    const stale = ctx.oplog.since(scope, remote.oplog.vector(scope))
    expect(remote.oplog.apply(scope, stale)).toMatchObject({ refused: 2, staleTaskWrites: true, waiting: 0 })
    expect(remote.projects.task(item.id)?.result).toBe('A shared write before transfer.')
    expect(remote.oplog.get(scope, 'task', item.id, TASK_LEASE)?.[TASK_LEASE]).toEqual(initialLease)
    expect(remote.projects.task(later.id)?.name).toBe(later.name)

    const formerTask = ctx.projects.task(item.id)!
    const loss = vi.fn()
    ctx.on('task/ownership-lost', loss)
    const transfer = remote.oplog.since(scope, ctx.oplog.vector(scope))
    const claim = transfer.findIndex(op => op.field === 'ownership')
    expect(claim).toBeGreaterThanOrEqual(0)
    ctx.oplog.apply(scope, transfer.slice(0, claim + 1))
    expect(loss).toHaveBeenCalledWith(item.projectId, item.id)
    expect(signal?.aborted).toBe(true)
    ctx.oplog.apply(scope, transfer.slice(claim + 1))
    await until(() => ctx.work.states().every(state => state.taskId !== item.id))
    expect(ctx.projects.task(item.id)).toMatchObject({ ownerNode: next.id, ownerCounter: 2 })
    expect(ctx.projects.task(item.id)?.result).toBe('A shared write before transfer.')
    expect(ctx.projects.task(item.id)?.error).toBeUndefined()
    expect(ctx.oplog.history(scope, 'task', 'result').map(change => change.value)).toEqual(['A shared write before transfer.'])
    await vi.advanceTimersByTimeAsync(120_000)
    expect(ctx.oplog.since(scope, remote.oplog.vector(scope))).toEqual([])
    loss.mockClear()
    expect(() => ctx.projects.renewTaskLease(formerTask)).toThrow('This computer lost the task.')
    expect(loss).toHaveBeenCalledWith(item.projectId, item.id)
    expect(ctx.oplog.since(scope, remote.oplog.vector(scope))).toEqual([])
  } finally {
    await ctx.fiber.dispose()
    await remote.fiber.dispose()
    vi.useRealTimers()
  }
})

it('keeps syncing a task owned by a previous version without a lease', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Mixed versions', goal: '' })
    const scope = `project:${project.id}`
    const node = 'legacy-computer'
    const at = new Date().toISOString()
    const ops = Object.entries({ name: 'Legacy task', ownerNode: node, status: 'In progress', result: 'Still working' })
      .map(([field, value], index) => ({
        id: `legacy-op-${index}`, scope, node, seq: index + 1, lamport: index + 1,
        entity: 'task', entityId: 'legacy-task', field, value, base: null, at,
      }))
    expect(ctx.oplog.apply(scope, ops)).toMatchObject({ applied: ops.length, refused: 0 })
    await Promise.resolve()
    const legacy = ctx.projects.task('legacy-task', project.id)
    expect(legacy).toMatchObject({ ownerNode: node, status: 'In progress', result: 'Still working' })
    expect(legacy?.ownerCounter).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each(['verified', 'different tree', 'owner returned'] as const)('prepares a backup review checkout only while its submission still matches (%s)', async scenario => {
  const owner = await core()
  const backupDir = join(temp, 'backup')
  mkdirSync(backupDir)
  const backup = await core(undefined, undefined, undefined, false, backupDir)
  try {
    pinOwnedFixtures(owner, backup)
    vi.spyOn(owner.work, 'reviewTasks').mockResolvedValue(undefined)
    vi.spyOn(backup.work, 'reviewTasks').mockResolvedValue(undefined)
    const origin = testCheckout(dataDir)
    const sh = (folder: string, ...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
    const base = sh(origin, 'rev-parse', 'HEAD')
    sh(origin, 'checkout', '-qb', 'task')
    writeFileSync(join(origin, 'task.txt'), 'The submitted changes\n')
    sh(origin, 'add', 'task.txt')
    sh(origin, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Task changes')
    const head = sh(origin, 'rev-parse', 'HEAD')
    const tree = sh(origin, 'rev-parse', (scenario === 'different tree' ? base : head) + '^{tree}')
    sh(origin, 'checkout', '-q', 'main')
    const project = owner.projects.create({ orgId: owner.orgs.active(), name: 'Shared review' })
    owner.projects.setFolder(project.id, origin)
    owner.projects.setReview(project.id, 'reviewer')
    vi.useFakeTimers({ toFake: ['Date'] })
    const task = owner.projects.createTask({ projectId: project.id, name: 'Review this', status: 'In progress', ownerNode: owner.nodes.self().id })
    expect(owner.projects.renewTaskLease(task)?.ownerCounter).toBe(task.ownerCounter)
    const notice = 'Review was interrupted.'
    owner.projects.record(task.id, { status: 'Review', worktree: '/other/computer', branch: 'task', diffStart: base, reviewTree: tree, reviewNotice: notice })
    vi.setSystemTime(Date.now() + TASK_LEASE_TAKEOVER_MS)
    const scope = `project:${project.id}`
    backup.projects.adopt(project)
    backup.oplog.apply(scope, owner.oplog.since(scope, backup.oplog.vector(scope)))
    const checkout = testCheckout(backupDir, join(backupDir, 'checkout'), origin)
    backup.projects.setFolder(project.id, checkout)
    const snapshot = backup.projects.task(task.id)!
    expect(backup.projects.reviewRepairLeaseExpired(snapshot, Date.now())).toBe(true)
    const repair = { version: 'test', count: 1, done: ['notice'], times: [Date.now()], note: 'Retry the review.' }
    const eligible = vi.fn().mockReturnValueOnce(true).mockReturnValue(scenario !== 'owner returned')
    expect(await backup.work.takeOverReviewRepair(snapshot, repair, eligible)).toBe(scenario === 'verified')
    const current = backup.projects.task(task.id)!
    if (scenario === 'verified') {
      expect(current).toMatchObject({ ownerNode: backup.nodes.self().id, reviewTree: tree, repair })
      expect(current.reviewNotice).toBeUndefined()
      expect(current.worktree).not.toBe(snapshot.worktree)
      expect(sh(current.worktree!, 'rev-parse', 'HEAD')).toBe(head)
      expect(readFileSync(join(current.worktree!, 'task.txt'), 'utf8')).toBe('The submitted changes\n')
    } else {
      expect(current).toEqual(snapshot)
    }
    expect(sh(checkout, 'status', '--porcelain')).toBe('')
  } finally {
    await backup.fiber.dispose()
    await owner.fiber.dispose()
    vi.useRealTimers()
  }
})

it.each([true, false])('retries an exhausted network every hour, before or after PR publication (%s)', async published => {
  const ctx = await core({ view: async () => undefined, find: async () => undefined, open: async () => { throw new Error('Unexpected open') } })
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.spyOn(ctx.work, 'reviewTasks').mockResolvedValue(undefined)
    const { task } = setup(ctx)
    const item = task('Retry the network')
    ctx.projects.setReview(item.projectId, 'reviewer')
    const now = () => ctx.projects.task(item.id)!
    const notice = 'Waiting for you: fetch: Network retries exhausted: Could not resolve host'
    const approval = { reviewer: 'Reviewer', at: Date.now() }
    ctx.projects.record(item.id, {
      status: 'Review', branch: 'task', worktree: dataDir, pushRepo: 'org/repo', reviewNotice: notice,
      reviewedBy: approval.reviewer, reviewedAt: approval.at,
      ...(published ? { dispatchState: 'awaiting_merge', approvalBy: 'reviewer', pr: 'https://github.com/org/repo/pull/1' } : {}),
    })
    const review: ReviewRecord = {
      id: 'approved-review', taskId: item.id, projectId: item.projectId, nodeId: ctx.nodes.self().id, nodeName: 'Here',
      agentId: 'reviewer', agentName: approval.reviewer, round: 1, source: reviewSource(now()), prompt: 'Review',
      state: 'queued', note: '', createdAt: approval.at,
    }
    ctx.projects.createReview(review)
    ctx.projects.recordReview(review, { state: 'approved', finishedAt: approval.at })
    const merge = vi.spyOn(ctx.work as unknown as { shipAndMerge: () => Promise<void> }, 'shipAndMerge').mockResolvedValue(undefined)
    for (const tries of [1, 2]) {
      vi.setSystemTime(Date.now() + NETWORK_RETRY_MS - 1)
      await ctx.work.checkMerges()
      expect(merge).toHaveBeenCalledTimes(tries - 1)
      vi.setSystemTime(Date.now() + 1)
      await ctx.work.checkMerges()
      expect(merge).toHaveBeenCalledTimes(tries)
      expect(now()).toMatchObject({ reviewedBy: approval.reviewer, mergeAgain: { tries } })
      expect(now().reviewNotice).toContain(tries === 1 ? 'Network retries exhausted:' : 'Network still unavailable after hourly retries:')
      expect(needsYou(ctx.projects.project(item.projectId)!, [now()])).toHaveLength(tries === 1 ? 0 : 1)
    }
    vi.setSystemTime(Date.now() + 2 * NETWORK_RETRY_MS)
    await ctx.work.checkMerges()
    expect(merge).toHaveBeenCalledTimes(2)
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it.each([true, false])('holds system sleep during a build only when keep-awake is enabled (%s)', async enabled => {
  const ctx = await core()
  const blocker = { start: vi.fn(() => 0), stop: vi.fn() }
  const setting = ctx.work.keepComputerAwake(blocker)
  let entered = false
  let release!: () => void
  const running = new Promise<void>(resolve => { release = resolve })
  reply = async function* () {
    entered = true
    await running
    yield 'Finished.'
  }
  try {
    expect(setting.enabled).toBe(true)
    if (!enabled) setting.setEnabled(false)
    const item = setup(ctx).task('Build a change')
    expect(blocker.start).not.toHaveBeenCalled()
    ctx.work.start(item.id)
    await until(() => entered)
    expect(blocker.start.mock.calls).toEqual(enabled ? [['prevent-app-suspension']] : [])
    expect(blocker.stop).not.toHaveBeenCalled()
    release()
    await until(() => ctx.work.states().length === 0)
    expect(ctx.projects.task(item.id)?.status).toBe('Review')
    expect(blocker.stop.mock.calls).toEqual(enabled ? [[0]] : [])
  } finally {
    release()
    await ctx.fiber.dispose()
  }
})

it.each(['router', 'merger'] as const)('holds system sleep only while the local %s has open tasks', async role => {
  const ctx = await core()
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const blocker = { start: vi.fn(() => 1), stop: vi.fn() }
  const setting = ctx.work.keepComputerAwake(blocker)
  try {
    const { scout, task } = setup(ctx, false)
    const item = task('Open work')
    const self = ctx.nodes.self().id
    const assign = (nodeId: string) => {
      if (role === 'router') ctx.projects.setRouter(item.projectId, { nodeId, name: 'Router', moves: true })
      else ctx.projects.setMerger(item.projectId, { nodeId, agentId: scout, name: 'Merger' })
    }
    assign('other-computer')
    expect(blocker.start).not.toHaveBeenCalled()
    assign(self)
    expect(blocker.start.mock.calls).toEqual([['prevent-app-suspension']])
    assign('other-computer')
    expect(blocker.stop.mock.calls).toEqual([[1]])

    assign(self)
    ctx.projects.record(item.id, { status: 'Done' })
    await vi.advanceTimersByTimeAsync(0)
    expect(blocker.stop.mock.calls).toEqual([[1], [1]])

    task('More work')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(blocker.start).toHaveBeenCalledTimes(3)
    expect(setting.setEnabled(false)).toBe(false)
    expect(blocker.stop).toHaveBeenCalledTimes(3)
    task('Other work')
    expect(blocker.start).toHaveBeenCalledTimes(3)
    expect(setting.setEnabled(true)).toBe(true)
    expect(blocker.start).toHaveBeenCalledTimes(4)
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
  expect(blocker.stop).toHaveBeenCalledTimes(4)
})

it('remembers that keep-awake is off after a restart with open work', async () => {
  const ctx = await core()
  const blocker = { start: vi.fn(() => 2), stop: vi.fn() }
  try {
    ctx.work.keepComputerAwake(blocker).setEnabled(false)
    const { task, scout } = setup(ctx, false)
    const item = task('Open after restart')
    ctx.projects.setMerger(item.projectId, { nodeId: ctx.nodes.self().id, agentId: scout, name: 'Merger' })
  } finally { await ctx.fiber.dispose() }

  const restarted = await core()
  try {
    expect(restarted.work.keepComputerAwake(blocker).enabled).toBe(false)
    expect(blocker.start).not.toHaveBeenCalled()
    expect(blocker.stop).not.toHaveBeenCalled()
  } finally { await restarted.fiber.dispose() }
})

it('keeps the computer awake while a local reviewer works, and removes the review\'s temporary folder after it', async () => {
  const ctx = await core()
  const blocker = { start: vi.fn(() => 4), stop: vi.fn() }
  ctx.work.keepComputerAwake(blocker)
  let finish!: (answer: string) => void
  const answer = new Promise<string>(resolve => { finish = resolve })
  try {
    const disk = join(temp, 'Review disk')
    mkdirSync(disk)
    ctx.work.setWorkFolder(disk)
    const { task } = setup(ctx, false)
    const item = task('Ready for a review')
    const reviewer = ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: 'fake', model: '', instructions: '' })
    const self = ctx.nodes.self()
    ctx.projects.setReview(item.projectId, 'reviewer')
    const current = ctx.projects.record(item.id, { status: 'Review', reviewAttempt: 'awake-review' })
    let step: string | undefined
    const reviewAnswer = vi.spyOn(ctx.work, 'reviewAnswer').mockImplementation(() => {
      step = tempRoot()
      return answer
    })
    ctx.projects.createReview({ id: 'awake-review', projectId: item.projectId, taskId: item.id, round: 1,
      agentId: reviewer.id, agentName: reviewer.name, nodeId: self.id, nodeName: self.name, source: reviewSource(current),
      prompt: 'Review', state: 'queued', note: '', createdAt: Date.now() })

    expect(blocker.start).not.toHaveBeenCalled()
    await ctx.work.reviewTasks()
    await until(() => reviewAnswer.mock.calls.length === 1)
    expect(dirname(dirname(step!))).toBe(join(disk, WORK_TMP))
    expect(basename(step!)).toMatch(/^r-/)
    expect(existsSync(step!)).toBe(true)
    expect(blocker.start).toHaveBeenCalledExactlyOnceWith('prevent-app-suspension')
    expect(blocker.stop).not.toHaveBeenCalled()
    finish('Looks good.\nVERDICT: approve')
    await until(() => ctx.work.states().length === 0)
    await until(() => !existsSync(step!))
    expect(existsSync(dirname(step!))).toBe(true)
    expect(blocker.stop).toHaveBeenCalledExactlyOnceWith(4)
  } finally {
    finish('Looks good.\nVERDICT: approve')
    await ctx.fiber.dispose()
  }
})

it.each([true, false])('holds system sleep for a linked merge check (execution records: %s)', async executionProof => {
  const ctx = await core()
  const blocker = { start: vi.fn(() => 3), stop: vi.fn() }
  ctx.work.keepComputerAwake(blocker)
  const proof = { checks: [{ command: 'npm test', executedCommand: 'npm test', exitCode: 0, testTotals: 'Tests  1 passed', tree: 'tree' }] }
  let finish!: (result: typeof proof | false) => void
  const running = new Promise<typeof proof | false>(resolve => { finish = resolve })
  try {
    const { scout, task } = setup(ctx)
    const item = task('Change approved elsewhere')
    const peer = 'other-computer'
    ctx.projects.setMerger(item.projectId, { nodeId: peer, agentId: scout, name: 'Merger' })
    ctx.projects.record(item.id, { status: 'Review', dispatchState: 'awaiting_merge', approvedHead: 'head', pushRepo: 'test/repo' })
    const origin = vi.spyOn(gitOperations, 'git').mockResolvedValueOnce({ code: 0, stdout: 'https://github.com/test/repo.git', stderr: '' })
    const check = vi.spyOn(mergeOperations, 'checkPeerMerge').mockReturnValueOnce(running)
    try {
      expect(blocker.start).not.toHaveBeenCalled()
      expect(ctx.work.peerMergeCheck(peer, item.id, 'check', Date.now() + 60_000,
        { base: 'base', head: 'head', tree: 'tree', full: false, ...(executionProof && { executionProof: true }) })).toBe('running')
      await until(() => check.mock.calls.length === 1)
      expect(blocker.start.mock.calls).toEqual([['prevent-app-suspension']])
      expect(blocker.stop).not.toHaveBeenCalled()
      finish(proof)
      await until(() => blocker.stop.mock.calls.length === 1)
      expect(blocker.stop).toHaveBeenCalledWith(3)
      expect(ctx.work.peerMergeCheck(peer, item.id, 'check', Date.now() + 60_000))
        .toEqual(executionProof ? proof : 'passed')
    } finally {
      origin.mockRestore()
      check.mockRestore()
    }
  } finally {
    finish(false)
    await ctx.fiber.dispose()
  }
})

it.each([
  { label: 'a first, small documentation build', expected: 'medium' },
  { label: 'a retry of the documentation build', retry: true, expected: 'high' },
  { label: 'a high-priority documentation build', task: { priority: 'High' as const }, expected: 'high' },
  { label: 'an unspecified file scope', task: { files: undefined }, expected: 'high' },
  { label: 'a code build', task: { files: ['src/code.ts'] }, expected: 'high' },
  { label: 'a sensitive documentation file', sensitive: true, expected: 'high' },
  { label: 'an agent set to fixed high', fixed: true, expected: 'high' },
  { label: 'a model with no medium level', levels: ['high'], expected: 'high' },
])('chooses native Codex effort for $label', async ({ task: change, retry, sensitive, fixed, levels, expected }) => {
  const ctx = await core()
  try {
    const seen: (string | undefined)[] = []
    ctx.effect(() => ctx.runtimes.add({
      ...fake, id: 'codex',
      status: async () => ({ ...await fake.status(), id: 'codex', effortLevels: levels ?? ['medium', 'high'] }),
      async *chat(request) {
        seen.push(request.bot.effort)
        yield { type: 'text', delta: 'Checked the task.' }
      },
    }))
    const agent = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'codex', model: 'm', effort: 'high',
      ...(fixed ? { codexAutoEffort: false } : {}), instructions: '' })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Documentation' })
    if (sensitive) ctx.projects.setMergePolicy(project.id, ['docs/**'], 200)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Fix a typo', priority: 'Low',
      prompt: 'Correct the typo in the requested file.', acceptance: 'The spelling is corrected.',
      files: ['docs/guide.md'], agentId: agent.id, ...change })
    if (retry) ctx.projects.record(task.id, { attempt: { runNumber: 1, attemptId: `${task.id}:1`, runId: 'previous', agentId: agent.id } })
    ctx.work.start(task.id)
    await until(() => seen.length === 1)
    expect(seen).toEqual([expected])
    expect(ctx.bots.get(agent.id)).toMatchObject({ effort: 'high', observedRuntime: { effort: expected } })
    expect(ctx.projects.task(task.id)?.observedRuntime?.effort).toBe(expected)
  } finally {
    await ctx.fiber.dispose()
  }
})

function planningTask(ctx: Context) {
  const builder = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'fake', model: '', instructions: 'Builder instructions' })
  const planner = ctx.bots.create({ name: 'Planner', role: 'researcher', runtime: 'fake', model: 'planner-model', instructions: 'Planner persona' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Planning', goal: 'Unrelated project goal' })
  const columns: BoardColumn[] = [
    { id: 'plan', label: 'Plan', kind: 'plan', seat: 'planner' },
    { id: 'build', label: 'Build', kind: 'build', seat: 'builder' },
    { id: 'review', label: 'Review', kind: 'review', seat: 'reviewer' },
    { id: 'approve', label: 'Approve', kind: 'approve' },
    { id: 'done', label: 'Done', kind: 'done' },
  ]
  const nodeId = ctx.nodes.self().id
  ctx.oplog.write(`project:${project.id}`, 'project', project.id, {
    desk: { id: 'test', version: 1, name: 'Test', descriptor: { columns } },
    boardColumnsEnabled: true,
    team: [
      { seat: 'builder', role: 'builder', agentId: builder.id, agentName: builder.name, nodeId },
      { seat: 'planner', role: 'researcher', agentId: planner.id, agentName: planner.name, nodeId },
    ],
  })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Change one file', prompt: 'Original request', files: ['src/app.ts'] })
  return { task, planner, builder }
}

function workflowSubmission(ctx: Context) {
  const { task, builder } = planningTask(ctx)
  const seat = ctx.bots.create({ name: 'Assigned reviewer', role: 'reviewer', runtime: 'fake', model: '', instructions: '' })
  const other = ctx.bots.create({ name: 'Other reviewer', role: 'reviewer', runtime: 'fake', model: '', instructions: '' })
  const nodeId = ctx.nodes.self().id
  ctx.projects.addTeamAgents(task.projectId, [{ seat: 'reviewer', role: 'reviewer', agentId: seat.id, agentName: seat.name, nodeId }])
  const running = { state: 'running' as const, attemptId: 'plan', revision: ctx.projects.planningRevision(task), request: task.prompt }
  ctx.projects.recordTaskPlanning(task.id, undefined, running)
  ctx.projects.recordTaskPlanning(task.id, running, { ...running, state: 'accepted', brief })
  ctx.projects.recordBuild(task.id, { status: 'In progress' })
  ctx.projects.recordBuild(task.id, { status: 'Review', result: 'Submitted work' })
  const finishReview = async (agent = seat, state: 'approved' | 'sent back' = 'approved') => {
    const id = `review-${agent.id}-${state}`
    const current = ctx.projects.record(task.id, { reviewAttempt: id })
    const record = { id, projectId: task.projectId, taskId: task.id, round: 1, agentId: agent.id, agentName: agent.name,
      nodeId, nodeName: 'Here', source: reviewSource(current), tree: current.reviewTree, prompt: 'Review',
      state: 'queued' as const, note: '', createdAt: Date.now() }
    ctx.projects.createReview(record)
    ctx.projects.recordReview(record, { state, note: state === 'approved' ? 'Reviewed the change.' : 'Correct the error handling.', finishedAt: Date.now() })
    await ctx.work.reviewTasks()
    return ctx.projects.task(task.id)!
  }
  return { task, seat, other, builder, finishReview }
}

const brief = { prompt: 'Implement the change', acceptance: 'Run the affected tests', files: ['src/app.ts'] }
const acceptedPlan = JSON.stringify({ state: 'accepted', brief })
const splitPlan = { state: 'split', slices: [{ ...brief, name: 'First' }, { ...brief, name: 'Second' }] }

it.each(['unchanged', 'changed'] as const)('revalidates the builder seat when recovering queued work (%s binding)', async binding => {
  let ctx = await core()
  try {
    const { task, planner, builder } = planningTask(ctx)
    const scope = `project:${task.projectId}`
    const calls: string[] = []
    reply = async function* (request) {
      calls.push(request.bot.id)
      yield request.bot.id === planner.id ? acceptedPlan : 'Build completed.'
    }
    await ctx.work.setBuilderLimit(0)
    await ctx.work.assignAndStart(task.id, { kind: 'person' })
    await until(() => ctx.projects.task(task.id)?.planning?.state === 'accepted')
    expect(ctx.projects.task(task.id)?.ownerNode).toBeUndefined()
    await ctx.work.assignAndStart(task.id, { kind: 'person' })
    expect(ctx.projects.task(task.id)).toMatchObject({
      status: 'In progress', dispatchState: 'queued', agentId: builder.id, ownerNode: ctx.nodes.self().id,
    })
    expect(ctx.work.builderStatus()).toMatchObject({ running: 0, queued: 1 })
    expect(calls).toEqual([planner.id])
    if (binding === 'changed') {
      const team = ctx.projects.project(task.projectId)!.team!
      ctx.oplog.write(scope, 'project', task.projectId, {
        team: team.map(seat => seat.seat === 'builder' ? { ...seat, agentId: planner.id } : seat),
      })
    }
    await ctx.fiber.dispose()
    ctx = await core()
    ctx.work.recover()
    if (binding === 'changed') {
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held', agentId: builder.id, error: expect.stringContaining('no longer matches') })
      expect(ctx.work.states()).toEqual([])
      expect(calls).toEqual([planner.id])
    } else {
      await until(() => ctx.projects.task(task.id)?.status === 'Review')
      expect(calls).toEqual([planner.id, builder.id])
      expect(() => ctx.work.start(task.id)).toThrow('cannot be started')
    }
  } finally { await ctx.fiber.dispose() }
})

it('runs the bound planner with task-only input and applies its brief without reserving a builder', async () => {
  const ctx = await core()
  const addWorktree = vi.spyOn(gitOperations, 'worktreeAdd')
  try {
    const { task, planner } = planningTask(ctx)
    const requests: RuntimeChatRequest[] = []
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    reply = async function* (request) {
      requests.push(request)
      await held
      yield acceptedPlan
    }
    await ctx.work.assignAndStart(task.id)
    await until(() => requests.length === 1)
    expect(requests[0]).toMatchObject({ bot: { id: planner.id }, model: 'planner-model' })
    expect(requests[0]?.workspace).toBeUndefined()
    expect(requests[0]?.messages).toHaveLength(1)
    expect(requests[0]?.messages[0]?.content).toContain('Original request')
    expect(requests[0]?.messages[0]?.content).not.toContain('Unrelated project goal')
    expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', planning: { state: 'running' } })
    expect(ctx.work.states()).toEqual([])
    expect(ctx.work.builderStatus()).toMatchObject({ running: 0, queued: 0 })
    await ctx.work.assignAndStart(task.id)
    release()
    await until(() => ctx.projects.task(task.id)?.planning?.state === 'accepted')
    expect(requests).toHaveLength(1)
    expect(ctx.projects.task(task.id)).toMatchObject({ ...brief, status: 'Backlog', planning: { state: 'accepted', request: task.prompt } })
    expect(ctx.projects.task(task.id)?.worktree).toBeUndefined()
    expect(addWorktree).not.toHaveBeenCalled()
  } finally {
    addWorktree.mockRestore()
    await ctx.fiber.dispose()
  }
})

it.each([
  ['clarification', JSON.stringify({ state: 'clarification', notice: 'Which behavior should change?' }), 'clarification'],
  ['split', JSON.stringify(splitPlan), 'split'],
  ['extra keys', JSON.stringify({ state: 'accepted', brief, attemptId: 'supplied' }), 'failed'],
  ['markdown', '```json\n' + acceptedPlan + '\n```', 'failed'],
  ['traversal', JSON.stringify({ state: 'accepted', brief: { ...brief, files: ['../app.ts'] } }), 'failed'],
  ['out-of-scope file', JSON.stringify({ state: 'accepted', brief: { ...brief, files: ['src/other.ts'] } }), 'failed'],
  ['empty file scope', JSON.stringify({ state: 'accepted', brief: { ...brief, files: [] } }), 'failed'],
  ['oversized reply', ' '.repeat(16_001) + acceptedPlan, 'failed'],
  ['tool use', acceptedPlan, 'failed'],
])('keeps the request in Plan after %s', async (scenario, answer, state) => {
  const ctx = await core()
  try {
    const { task } = planningTask(ctx)
    if (scenario === 'tool use') commandReports = () => [{ type: 'command', outcome: 'denied' }]
    reply = async function* () { yield answer }
    ctx.work.start(task.id)
    await until(() => ctx.projects.task(task.id)?.planning?.state === state)
    const current = ctx.projects.task(task.id)
    expect(current).toMatchObject({ status: 'Backlog', prompt: task.prompt, files: task.files })
    if (state === 'clarification') expect(current?.planning).toMatchObject({ notice: 'Which behavior should change?' })
    if (state === 'split') {
      expect(current?.planning).toMatchObject(splitPlan)
      expect(() => ctx.work.start(task.id)).toThrow('Confirm the proposed split')
      expect(ctx.projects.board(task.projectId)).toHaveLength(1)
    }
    if (state === 'failed') expect(current?.planning).toHaveProperty('notice', expect.any(String))
  } finally { await ctx.fiber.dispose() }
})

it.each(['stop', 'timeout', 'edit', 'restart'] as const)('ignores late planning replies after %s and accepts a fresh retry', async action => {
  let ctx = await core()
  let release!: () => void
  try {
    const { task } = planningTask(ctx)
    const held = new Promise<void>(resolve => { release = resolve })
    const requests: RuntimeChatRequest[] = []
    reply = async function* (request) {
      requests.push(request)
      await held
      yield acceptedPlan
    }
    const timeout = new AbortController()
    const realTimeout = AbortSignal.timeout
    const timer = action === 'timeout' ? vi.spyOn(AbortSignal, 'timeout')
      .mockImplementation(ms => ms === 120_000 ? timeout.signal : realTimeout(ms)) : undefined
    try { ctx.work.start(task.id) } finally { timer?.mockRestore() }
    await until(() => requests.length === 1)
    const previous = ctx.projects.task(task.id)?.planning
    if (action === 'stop') {
      ctx.work.stop(task.id)
      expect(ctx.projects.task(task.id)?.planning).toMatchObject({ state: 'failed', notice: expect.stringContaining('stopped') })
    } else if (action === 'timeout') {
      timeout.abort()
      await until(() => ctx.projects.task(task.id)?.planning?.state === 'failed')
      expect(ctx.projects.task(task.id)?.planning).toMatchObject({ notice: expect.stringContaining('timed out') })
    } else if (action === 'edit') {
      ctx.projects.updateTask(task.id, { acceptance: 'Keep the new requirement' })
      expect(ctx.projects.task(task.id)?.planning).toBeUndefined()
    } else {
      await ctx.fiber.dispose()
      ctx = await core()
      expect(ctx.work.recover()).toBe(1)
      expect(ctx.projects.task(task.id)?.planning).toMatchObject({ state: 'failed', notice: expect.stringContaining('interrupted') })
    }
    reply = async function* () { yield JSON.stringify({ state: 'accepted', brief: { ...brief, prompt: 'Fresh brief' } }) }
    ctx.work.start(task.id)
    await until(() => ctx.projects.task(task.id)?.planning?.state === 'accepted')
    release()
    await new Promise(resolve => setImmediate(resolve))
    expect(requests[0]?.signal.aborted).toBe(true)
    expect(ctx.projects.task(task.id)).toMatchObject({ prompt: 'Fresh brief', planning: { state: 'accepted', attemptId: expect.not.stringMatching(previous!.attemptId) } })
  } finally {
    release?.()
    await ctx.fiber.dispose()
  }
})

it.each(['hand in', 'stop after taking', 'stop before taking'] as const)('clears outside session notices on %s', async finish => {
  const ctx = await core()
  try {
    const device = { id: 'device', name: 'Paired device', pairedAt: 0, online: true, mcp: true, buildTasks: true }
    await ctx.plugin(session, { devices: () => [device] })
    const agent = ctx.bots.create({ name: 'Outside builder', role: 'builder', runtime: 'session', model: device.id, instructions: '' })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Session project', goal: 'Finish the task.' })
    const folder = join(dataDir, 'project')
    mkdirSync(folder)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: folder })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'Initial'], { cwd: folder })
    ctx.projects.setFolder(project.id, testCheckout(dataDir, folder))
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Build from outside', agentId: agent.id })
    const current = () => ctx.projects.task(task.id)
    const cardText = () => cardActivity({
      run: ctx.work.states().find(run => run.taskId === task.id),
      online: true, now: Date.now(), agent: agent.name, computer: 'this computer',
    }).text

    ctx.work.start(task.id)
    await until(() => current()?.dispatchState === 'working')
    expect(current()).toMatchObject({ dispatchState: 'working', waitNotice: 'Waiting for Outside builder to take it.' })
    expect(cardText()).toBe('Waiting for Outside builder to take it.')
    await until(() => ctx.workOrders.open(agent.id) !== undefined)
    if (finish !== 'stop before taking') {
      expect(ctx.workOrders.take(agent.id)?.takenAt).toEqual(expect.any(Number))
      await until(() => current()?.waitNotice === 'Outside builder is working on it.')
      expect(cardText()).toBe('Outside builder is working on it.')
    }

    if (finish === 'hand in') expect(ctx.workOrders.handIn(agent.id, 'Finished the task.')).toBe(true)
    else ctx.work.stop(task.id)
    await until(() => current()?.status === (finish === 'hand in' ? 'Review' : 'Backlog') && ctx.work.states().length === 0)
    expect(current()?.waitNotice).toBeUndefined()
    expect(ctx.workOrders.open(agent.id)).toBeUndefined()
  } finally { await ctx.fiber.dispose() }
})

it('continues the same build after two drops without sending it to Backlog', async () => {
  const ctx = await core(undefined, undefined, { builderSpacingMs: 0, connectionRetryMs: [50, 100] }, true)
  try {
    const draft = setup(ctx, false).task('Recover this')
    const folder = join(dataDir, 'project')
    mkdirSync(folder)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: folder })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'Initial'], { cwd: folder })
    ctx.projects.setFolder(draft.projectId, testCheckout(dataDir, folder))
    ctx.projects.setAccess(draft.projectId, 'full')
    const states: Task[] = []
    ctx.on('board/changed', ({ projectId, changes }) => {
      if (!changes.some(change => change.topic === 'tasks' && change.id === draft.id)) return
      const current = ctx.projects.task(draft.id, projectId)
      if (current !== undefined) states.push(current)
    })
    const folders: string[] = []
    reply = async function* (request) {
      const workspace = request.workspace!.folder
      folders.push(workspace)
      if (folders.length === 1) {
        writeFileSync(join(workspace, 'kept.txt'), 'unfinished work')
        throw new Error('Reconnecting... 2/5 (unexpected status 503 Service Unavailable)')
      }
      expect(readFileSync(join(workspace, 'kept.txt'), 'utf8')).toBe('unfinished work')
      if (folders.length === 2) throw new Error('stream disconnected before completion')
      yield 'Finished the work.'
    }
    ctx.work.start(draft.id, { kind: 'person' })
    await until(() => ctx.projects.task(draft.id)?.status === 'Review' && ctx.work.states().length === 0)
    expect(folders).toHaveLength(3)
    expect(new Set(folders).size).toBe(1)
    expect(states.every(task => task.status === 'In progress' || task.status === 'Review')).toBe(true)
    expect(states.some(task => /Trying again at \d{2}:\d{2} \(2 of 3\)/.test(task.waitNotice ?? ''))).toBe(true)
    expect(new Set(states.flatMap(task => task.attempt?.attemptId ?? [])).size).toBe(1)
    expect(new Set(states.flatMap(task => task.attempt?.runId ?? [])).size).toBe(3)
    expect(ctx.projects.task(draft.id)?.connectionRetry).toBeUndefined()
    expect(ctx.projects.task(draft.id)?.waitNotice).toBeUndefined()
    const finished = await ctx.log.query({ eventPrefix: 'task.run_finished' })
    expect(finished.entries).toContainEqual(expect.objectContaining({
      data: expect.objectContaining({ reason: 'stream disconnected before completion' }),
    }))
    const { entries } = await ctx.log.query({ eventPrefix: 'run.connection_' })
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'run.connection_dropped', data: expect.objectContaining({ reasonKind: 'server-error', tryNumber: 1, nextTryAt: expect.any(Number) }) }),
      expect.objectContaining({ event: 'run.connection_dropped', data: expect.objectContaining({ reasonKind: 'stream-disconnected', tryNumber: 2, nextTryAt: expect.any(Number) }) }),
      expect.objectContaining({ event: 'run.connection_recovered', data: expect.objectContaining({ tryNumber: 3 }) }),
    ]))
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each([
  { name: '15 minutes of silence', minutes: 15, reason: 'The build produced no output for 15 min.' },
  { name: 'one hour with regular output', minutes: 60, reason: 'The build reached its 1 h time limit.' },
])('stops and retries a build after $name', async ({ minutes, reason }) => {
  const retryMs = 50
  const ctx = await core(undefined, undefined, { builderSpacingMs: 0, connectionRetryMs: [retryMs] })
  vi.useFakeTimers()
  try {
    const { scout, task } = setup(ctx)
    const draft = task('Finish after a timeout')
    const requests: RuntimeChatRequest[] = []
    let began!: () => void
    const started = new Promise<void>(resolve => { began = resolve })
    let release = () => {}
    reply = async function* (request) {
      requests.push(request)
      if (requests.length === 1) {
        began()
        if (minutes === 60) {
          for (let elapsed = 0; elapsed < minutes; elapsed += 10) {
            if (elapsed > 0) await new Promise<void>(resolve => { setTimeout(resolve, 10 * 60_000) })
            yield 'Still working. '
          }
        }
        // The task must retry even when the stream remains blocked after being aborted.
        await new Promise<void>(resolve => { release = resolve })
      } else {
        yield 'Finished the work.'
      }
    }
    try {
      ctx.work.start(draft.id, { kind: 'person' })
      await started
      await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1)
      expect(requests[0]?.signal.aborted).toBe(false)
      expect(ctx.projects.task(draft.id)?.dispatchState).toBe('working')
      await vi.advanceTimersByTimeAsync(1)
      expect(requests[0]?.signal.aborted).toBe(true)
      expect(ctx.projects.task(draft.id)).toMatchObject({ status: 'In progress', agentId: scout, dispatchState: 'queued',
        error: reason, connectionRetry: { drops: 1, at: Date.now() + retryMs } })

      await vi.advanceTimersByTimeAsync(retryMs)
      await until(() => ctx.projects.task(draft.id)?.status === 'Review')
      expect(requests).toHaveLength(2)
      expect(requests[1]?.workspace?.folder).toBe(requests[0]?.workspace?.folder)
      expect(ctx.projects.task(draft.id)?.error).toBeUndefined()
    } finally {
      release()
    }
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('leaves a build working while it waits for the person to answer', async () => {
  const ctx = await core()
  vi.useFakeTimers()
  const chat = vi.spyOn(fake, 'chat')
  try {
    const draft = setup(ctx).task('Wait for an answer')
    const approval = { id: 'question', tool: 'confirm', reason: 'Can I continue?' }
    let waiting: AbortSignal | undefined
    let answer!: () => void
    const answered = new Promise<void>(resolve => { answer = resolve })
    chat.mockImplementation(async function* ({ signal }) {
      yield { type: 'approval', approval: { ...approval, state: 'asking' } }
      waiting = signal
      await answered
      yield { type: 'approval', approval: { ...approval, state: 'allowed' } }
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 14 * 60_000)
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
      yield { type: 'text', delta: 'Finished after the answer.' }
    })
    try {
      ctx.work.start(draft.id, { kind: 'person' })
      await until(() => waiting !== undefined)
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
      expect(waiting?.aborted).toBe(false)
      expect(ctx.projects.task(draft.id)).toMatchObject({ status: 'In progress', dispatchState: 'working' })
      expect(ctx.projects.task(draft.id)?.connectionRetry).toBeUndefined()
      answer()
      await vi.advanceTimersByTimeAsync(14 * 60_000)
      await until(() => ctx.projects.task(draft.id)?.status === 'Review')
      expect(chat).toHaveBeenCalledTimes(1)
    } finally {
      answer()
    }
  } finally {
    chat.mockRestore()
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('hands the last provider error to the person after three automatic retries', async () => {
  const ctx = await core(undefined, undefined, { builderSpacingMs: 0, connectionRetryMs: [5, 5, 5] }, true)
  try {
    const { task, scout } = setup(ctx)
    const draft = task('Wait for the service')
    await ctx.plugin(Scheduler)
    ctx.projects.setAutoRun(draft.projectId, true)
    let starts = 0
    reply = async function* () {
      starts++
      if (starts <= 4) throw new Error(`Connection reset on run ${starts}`)
      yield 'Finished after the person restarted work.'
    }
    ctx.work.start(draft.id, { kind: 'person' })
    await until(() => ctx.projects.task(draft.id)?.dispatchState === 'failed' && ctx.work.states().length === 0)
    expect(await ctx.scheduler.look()).toEqual([])
    expect(starts).toBe(4)
    expect(ctx.projects.task(draft.id)).toMatchObject({
      status: 'Backlog', dispatchState: 'failed', agentId: scout, error: 'Connection reset on run 4',
    })
    const { entries } = await ctx.log.query({ eventPrefix: 'run.connection_dropped' })
    expect(entries).toHaveLength(4)
    expect(entries).toContainEqual(expect.objectContaining({ data: expect.objectContaining({ tryNumber: 4, nextTryAt: null }) }))
    ctx.work.start(draft.id, { kind: 'person' })
    await until(() => ctx.projects.task(draft.id)?.status === 'Review')
    expect(starts).toBe(5)
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each(['503', '429', 'ENOTEMPTY', 'step ENOTEMPTY'] as const)('retries a Codex %s after the wait and clears the previous run’s temporary folder', async failure => {
  const ctx = await core(undefined, undefined, { builderSpacingMs: 0, connectionRetryMs: [100] }, true)
  try {
    ctx.effect(() => ctx.runtimes.add({ ...fake, id: 'codex', status: async () => ({ ...await fake.status(), id: 'codex' }) }))
    const { scout, task } = setup(ctx)
    ctx.bots.update(scout, { runtime: 'codex' })
    const item = task('Continue Codex work')
    const starts: number[] = []
    let firstStep: string | undefined
    reply = async function* ({ workspace }) {
      starts.push(Date.now())
      const root = join(workspace!.folder, '.perkos')
      const leftover = join(root, '.perkos-codex-tmp-stale')
      if (starts.length === 1) {
        firstStep = tempRoot()
        writeFileSync(join(firstStep, 'scratch'), 'unfinished temporary work')
        mkdirSync(leftover, { recursive: true })
        writeFileSync(join(leftover, 'scratch'), 'unfinished temporary work')
        writeFileSync(join(root, 'keep'), 'keep this')
        const reasons = {
          '503': 'Reconnecting... 2/5 (unexpected status 503 Service Unavailable)',
          '429': 'HTTP 429 Too Many Requests',
          ENOTEMPTY: `ENOTEMPTY, Directory not empty: '${leftover}'`,
          'step ENOTEMPTY': `ENOTEMPTY, Directory not empty: '${firstStep}'`,
        }
        throw new Error(reasons[failure])
      }
      expect(existsSync(leftover)).toBe(false)
      expect(existsSync(firstStep!)).toBe(false)
      expect(dirname(tempRoot())).toBe(dirname(firstStep!))
      expect(readFileSync(join(root, 'keep'), 'utf8')).toBe('keep this')
      yield 'Finished the work.'
    }
    ctx.work.start(item.id, { kind: 'person' })
    await until(() => ctx.projects.task(item.id)?.status === 'Review')
    expect(starts).toHaveLength(2)
    const { entries } = await ctx.log.query({ eventPrefix: 'run.connection_dropped', taskId: item.id })
    expect(entries).toMatchObject([{ data: { tryNumber: 1, nextTryAt: expect.any(Number) } }])
    expect(starts[1]).toBeGreaterThanOrEqual(Number(field(entries[0]?.data, 'nextTryAt')))
  } finally { await ctx.fiber.dispose() }
})

it('journals the builder limit loaded at startup and each saved change', async () => {
  writeFileSync(join(dataDir, 'builder-settings.json'), JSON.stringify({ limit: 2 }))
  const ctx = await core(undefined, undefined, {}, true)
  try {
    expect(ctx.work.builderStatus()).toMatchObject({ setting: 2 })
    ctx.work.setBuilderLimit('auto')
    ctx.work.setBuilderLimit(3)
    const { entries } = await ctx.log.query({ eventPrefix: 'work.builder_limit_' })
    expect(entries).toHaveLength(3)
    expect(entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'work.builder_limit_loaded', data: { setting: 2 } }),
      expect.objectContaining({ event: 'work.builder_limit_changed', data: { before: 2, after: 'auto' } }),
      expect.objectContaining({ event: 'work.builder_limit_changed', data: { before: 'auto', after: 3 } }),
    ]))
  } finally {
    await ctx.fiber.dispose()
  }
})

it('moves a build with denied commands to a proven local builder before review', async () => {
  const ctx = await core()
  try {
    await ctx.plugin(Log, { dataDir })
    const { scout, task } = setup(ctx, false)
    const ready = ctx.bots.create({ name: 'Ready', role: 'builder', runtime: 'fake', model: '', instructions: '' })
    const blocked = task('Repair this')
    const folder = join(dataDir, 'project')
    mkdirSync(folder)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: folder })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'Initial'], { cwd: folder })
    ctx.projects.setFolder(blocked.projectId, testCheckout(dataDir, folder))
    ctx.projects.setAccess(blocked.projectId, 'full')
    const attempts: Array<{ agent: string; folder?: string; prompt: string }> = []
    commandReports = request => {
      const prompt = request.messages.at(-1)?.content ?? ''
      if (prompt.includes('Your task: Repair this')) attempts.push({ agent: request.bot.id, folder: request.workspace?.folder, prompt })
      if (request.bot.id === scout && prompt.includes('Your task: Repair this')) {
        writeFileSync(join(request.workspace!.folder, 'draft.txt'), 'first builder’s edit')
        return [{ type: 'command', outcome: 'denied' }, { type: 'command', outcome: 'denied' }]
      }
      if (request.bot.id === ready.id) return [{ type: 'command', outcome: 'ran' }]
      return []
    }
    let unblock!: () => void
    const paused = new Promise<void>(resolve => { unblock = resolve })
    reply = async function* (request) {
      if (request.bot.id === ready.id && request.messages.at(-1)?.content.includes('Your task: Repair this')) await paused
      yield 'Done.'
    }
    ctx.chats.send(ready.id, 'Can you run a command?')
    await until(() => ctx.bots.get(ready.id)?.commandOutcome === 'ran')
    ctx.work.start(blocked.id)
    try {
      await until(() => attempts.length === 2)
      expect(attempts.map(attempt => attempt.agent)).toEqual([scout, ready.id])
      expect(attempts[1]?.folder).toBe(attempts[0]?.folder)
      expect(readFileSync(join(attempts[1]!.folder!, 'draft.txt'), 'utf8')).toBe('first builder’s edit')
      expect(attempts[1]?.prompt).toContain('The last attempt could not run commands, so nothing in the folder was ever run. Run the checks before trusting it.')
      expect(ctx.projects.task(blocked.id)).toMatchObject({ agentId: ready.id, status: 'In progress', commandAttempt: { denied: true, ran: false } })
      expect(ctx.projects.task(blocked.id)?.reviewRounds).toBeUndefined()
      expect(ctx.projects.reviews(blocked.projectId)).toHaveLength(0)
      const logged = (await ctx.log.query({ eventPrefix: 'build.no_commands' })).entries
      expect(logged).toHaveLength(1)
      expect(logged[0]).toMatchObject({ agentId: scout, nodeId: ctx.nodes.self().id, taskId: blocked.id, runId: ctx.projects.task(blocked.id)?.commandAttempt?.id })
      expect(cannotRunCommands(ctx.bots.get(scout))).toBe(true)
      const unassigned = ctx.projects.createTask({ projectId: blocked.projectId, name: 'Pick a builder', ownerNode: ctx.nodes.self().id })
      expect((await ctx.work.pickAgent(unassigned.id)).agentId).toBe(ready.id)
      expect(() => task('Another build')).toThrow('Permission to run commands was denied.')
      commandReports = () => [{ type: 'command', outcome: 'ran' }]
      ctx.chats.send(scout, 'Can you run a command?')
      await until(() => ctx.bots.get(scout)?.commandOutcome === 'ran')
      const next = task('Another build')
      ctx.work.start(next.id)
      await until(() => ctx.projects.task(next.id)?.status === 'Review')
    } finally { unblock() }
    await until(() => ctx.projects.task(blocked.id)?.status === 'Review')
  } finally { await ctx.fiber.dispose() }
})

it.each(['local builder', 'no replacement', 'replacement also refuses'])('handles exhausted edit retries with %s', async scenario => {
  const ctx = await core()
  try {
    const { scout, task } = setup(ctx)
    const item = task('Edit the files')
    const replacement = scenario === 'no replacement' ? undefined
      : ctx.bots.create({ name: 'Ready', role: 'builder', runtime: 'fake', model: '', instructions: '' })
    ctx.bots.observeCommand(scout, 'ran')
    if (replacement) ctx.bots.observeCommand(replacement.id, 'ran')
    const attempts: string[] = []
    commandReports = request => {
      attempts.push(request.bot.id)
      return request.bot.id === scout || scenario === 'replacement also refuses'
        ? [{ type: 'command', outcome: 'denied', input: { command: 'touch draft.txt' } }] : []
    }
    const question = 'The builder still could not edit the files after two retries. How would you like to continue?'
    const questions = () => ctx.oplog.list(`project:${item.projectId}`, 'coordination')
      .map(({ fields }) => fields).filter(fields => fields.kind === 'question')

    ctx.work.start(item.id)
    await until(() => ctx.projects.task(item.id)?.status === 'Review' || ctx.projects.task(item.id)?.dispatchState === 'held')
    if (scenario === 'local builder') {
      expect(ctx.projects.task(item.id)).toMatchObject({ status: 'Review', agentId: replacement?.id })
      expect(questions()).toEqual([])
    } else {
      expect(ctx.projects.task(item.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held', error: question })
      expect(questions()).toEqual([expect.objectContaining({ taskId: item.id, text: question })])
    }
    expect(attempts).toEqual([scout, scout, scout, ...(replacement ? [replacement.id] : [])])
    expect(cannotRunCommands(ctx.bots.get(scout))).toBe(false)
  } finally { await ctx.fiber.dispose() }
})

it.each(['gitBuildBase', 'worktreeAdd'] as const)('retries a Git failure in %s and starts the task', async operation => {
  const ctx = await core(undefined, undefined, undefined, true)
  const git = vi.spyOn(gitOperations, operation)
    .mockRejectedValueOnce(new Error("Connection reset for 'https://build-user:example-pass@example.invalid/team/project?access_token=example-query'\nThe remote disconnected.\nAuthorization: Basic ZmFrZS1mb3ItdGVzdA=="))
    .mockRejectedValueOnce(new Error('Remote temporarily unavailable'))
  try {
    const { task } = setup(ctx)
    const item = task('Retry the checkout')
    const observed: string[] = []
    ctx.on('oplog/changed', scope => {
      const error = ctx.projects.task(item.id)?.error
      if (scope === `project:${item.projectId}` && error && !observed.includes(error)) observed.push(error)
    })
    ctx.work.start(item.id)
    await until(() => ctx.projects.task(item.id)?.status === 'Review')

    expect(git).toHaveBeenCalledTimes(3)
    expect(observed).toHaveLength(2)
    expect(observed[0]).toContain('Connection reset for')
    expect(observed[0]).not.toMatch(/build-user|example-pass|example-query|remote disconnected|[\r\n]/i)
    expect(ctx.projects.task(item.id)?.error).toBeUndefined()
    const journal = (await ctx.log.query({ eventPrefix: 'error.caught', taskId: item.id })).entries
    expect(journal).toEqual(expect.arrayContaining([
      expect.objectContaining({ data: expect.objectContaining({ message: expect.stringContaining('The remote disconnected.'), tryNumber: 1, pauseMs: 250 }) }),
      expect.objectContaining({ data: expect.objectContaining({ message: 'Remote temporarily unavailable', tryNumber: 2, pauseMs: 500 }) }),
    ]))
    expect(JSON.stringify(journal)).toContain('https://example.invalid/team/project')
    expect(JSON.stringify(journal)).not.toMatch(/build-user|example-pass|example-query|ZmFrZS1mb3ItdGVzdA/)
  } finally {
    git.mockRestore()
    await ctx.fiber.dispose()
  }
})

it('raises one computer notice for two GitHub access failures and resumes queued work when access returns', async () => {
  const ctx = await core(undefined, undefined, { builderSpacingMs: 0, githubAccessRetryMs: 100 }, true)
  const repo = 'Owner/Repo'
  const failure = `GitHub did not let this computer read ${repo}. Sign in to GitHub here with an account that can read it: run \`gh auth login\` in a terminal.`
  const base = vi.spyOn(gitOperations, 'gitBuildBase')
  let refuseReads!: () => void
  const refused = new Promise<void>(resolve => { refuseReads = resolve })
  let restored = false
  let failedReads = 0
  let commit: string
  base.mockImplementation(async () => {
    if (restored) return { ref: 'main', commit }
    await refused
    failedReads++
    throw new Error(failure)
  })
  try {
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
    await ctx.plugin(Health, { dataDir, everyMs: 0 })
    await ctx.health.ready
    await ctx.plugin(Scheduler)
    ctx.work.setBuilderLimit(2)
    const { task } = setup(ctx, false)
    const first = task('First build')
    const checkout = testCheckout(dataDir, join(dataDir, 'github-checkout'), `https://github.com/${repo}.git`)
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim()
    const project = ctx.projects.setFolder(first.projectId, checkout)
    const secondBuilder = ctx.bots.create({ name: 'Second builder', role: 'builder', runtime: 'fake', model: '', instructions: '' })
    const second = ctx.projects.createTask({ projectId: project.id, name: 'Second build', agentId: secondBuilder.id })
    ctx.work.start(first.id)
    ctx.work.start(second.id)
    await until(() => base.mock.calls.length === 2)
    refuseReads()
    await until(() => failedReads >= 2 && ctx.work.states().every(run => run.state === 'queued'))

    const pending = task('Ready but taking no new work here')
    ctx.projects.setAutoRun(project.id, true)
    expect(await ctx.scheduler.look()).toEqual([])
    expect(ctx.projects.task(pending.id)?.status).toBe('Backlog')
    expect(() => ctx.work.start(pending.id)).toThrow('Waiting for this computer to regain GitHub access')
    expect(ctx.work.githubAccessBlocked(project.id)).toBe(true)
    const messages = () => ctx.coordinator.messages(project.id).filter(message => message.ok !== true && message.to === 'person')
    expect(messages()).toMatchObject([{ text: expect.stringContaining(failure) }])
    expect(messages()[0]?.taskId).toBeUndefined()
    expect(waitingNotice({ projectId: project.id, projectName: project.name, tasks: ctx.projects.board(project.id),
      messages: messages(), self: ctx.nodes.self().id, hub: false })).toMatchObject({ count: 1, taskIds: [] })

    restored = true
    await until(() => [first, second, pending].every(item => ctx.projects.task(item.id)?.status === 'Review'))
    expect(ctx.work.githubAccessBlocked(project.id)).toBe(false)
    expect(messages()).toEqual([])
  } finally {
    refuseReads()
    await ctx.fiber.dispose()
    base.mockRestore()
  }
})

it('hands off a task after three Git failures to a builder with a checked project folder', async () => {
  const ctx = await core()
  const remoteDir = join(dataDir, 'destination')
  mkdirSync(remoteDir)
  const remote = await core(undefined, undefined, undefined, false, remoteDir)
  const prepare = vi.spyOn(gitOperations, 'worktreeAdd')
  try {
    const { task } = setup(ctx)
    const item = task('Move the checkout')
    const project = ctx.projects.project(item.projectId)!
    remote.projects.adopt(project)
    remote.projects.setFolder(project.id, testCheckout(remoteDir, join(remoteDir, 'checkout'), project.folder))
    const builder = remote.bots.create({ name: 'Destination builder', role: 'builder', runtime: 'fake', model: '', instructions: '' }, { unscoped: true })
    for (let attempt = 0; attempt < 3; attempt++) prepare.mockRejectedValueOnce(new Error('Could not create the checkout'))
    const destination = { ...remote.nodes.self(), state: 'online' as const, url: '', queued: [], linkedAt: 0 }
    const unready = { ...destination, id: 'no-checkout', name: 'No checkout' }
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([unready, destination])
    const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args) => {
      if (method === 'projects.folderReady') return nodeId === destination.id && remote.projects.readyFolder(project.id, String(args[1])) !== undefined
      if (nodeId === destination.id && method === 'bots.list') return remote.bots.list()
      throw new Error(`Unexpected call to ${nodeId}: ${method}`)
    })

    ctx.work.start(item.id)
    await until(() => ctx.projects.task(item.id)?.ownerNode === destination.id)
    expect(prepare).toHaveBeenCalledTimes(3)
    expect(call.mock.calls.map(([node, method]) => [node, method])).toEqual([
      [unready.id, 'projects.folderReady'], [destination.id, 'projects.folderReady'], [destination.id, 'bots.list'],
    ])
    expect(ctx.projects.task(item.id)).toMatchObject({ status: 'In progress', dispatchState: 'queued', agentId: builder.id,
      error: expect.stringContaining('Could not create the checkout') })
    expect(ctx.projects.task(item.id)?.attempt).toBeUndefined()

    const scope = `project:${project.id}`
    remote.oplog.apply(scope, ctx.oplog.since(scope, {}))
    await until(() => remote.projects.task(item.id)?.status === 'Review')
    expect(remote.projects.task(item.id)).toMatchObject({ ownerNode: destination.id, agentId: builder.id, attempt: { runNumber: 1 } })
    expect(remote.projects.task(item.id)?.error).toBeUndefined()
  } finally {
    prepare.mockRestore()
    await ctx.fiber.dispose()
    await remote.fiber.dispose()
  }
})

it.each([true, false])('moves a legacy command retry without a worktree to an able builder (%s)', async remoteCanRun => {
  const ctx = await core()
  try {
    await ctx.plugin(Log, { dataDir })
    await ctx.plugin(Scheduler)
    const { scout, task } = setup(ctx)
    const item = task('Build it')
    const remote = { id: 'studio', name: 'Studio', state: 'online' as const, url: '', queued: [], linkedAt: 0 }
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([remote])
    vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method) => {
      if (method === 'projects.folderReady') return true
      if (method === 'bots.list') return [{ ...ctx.bots.get(scout), id: 'remote-builder', name: 'Studio builder', commandDeniedUntil: undefined, commandOutcome: remoteCanRun ? 'ran' : undefined }]
      if (method === 'orgs.list') return { orgs: ctx.orgs.list() }
      if (method === 'tasks.work') return []
      if (method === 'nodes.builderStatus') return { cores: 8, limit: 2, running: 0 }
      if (method === 'nodes.load') return undefined
      throw new Error(method)
    })
    ctx.bots.observeCommand(scout, 'denied', item.projectId)
    const recovering = ctx.projects.record(item.id, { status: 'In progress', dispatchState: 'working' })
    await ctx.work.retryWithoutCommands(recovering, ctx.bots.get(scout)!, ctx.projects.project(item.projectId)!)
    const current = ctx.projects.task(item.id)!
    expect(current.status).toBe('Backlog')
    expect(current.reviewRounds).toBeUndefined()
    expect(ctx.projects.reviews(item.projectId)).toHaveLength(0)
    if (remoteCanRun) {
      expect(current).toMatchObject({ ownerNode: remote.id, agentId: 'remote-builder', dispatchState: 'command_retry' })
      expect(needsYou({ id: item.projectId }, [current])).toHaveLength(0)
    } else {
      expect(current).toMatchObject({ ownerNode: ctx.nodes.self().id, agentId: scout, error: 'Scout cannot run commands.', dispatchState: 'failed' })
      expect(needsYou({ id: item.projectId }, [current])).toMatchObject([{ taskId: item.id, reason: expect.stringContaining('Scout cannot run commands') }])
      ctx.work.start(item.id, { kind: 'person' })
      await until(() => ctx.projects.task(item.id)?.dispatchState === 'failed')
      expect(ctx.projects.task(item.id)?.commandBlockId).toBe(current.commandBlockId)
    }
    const { entries } = await ctx.log.query({ eventPrefix: 'repair.build_commands_' })
    expect(entries).toHaveLength(1)
    expect(selfRepairTotals(entries.flatMap(entry => repairStepOf({ ...entry }) ?? []), new Set())).toEqual({ repaired: Number(remoteCanRun), handed: Number(!remoteCanRun), byHand: 0 })
  } finally { await ctx.fiber.dispose() }
})

it('does not route from an answer that mentions denial or from a mixed command result', async () => {
  const ctx = await core()
  try {
    await ctx.plugin(Log, { dataDir })
    const { scout, task } = setup(ctx)
    reply = async function* () { yield 'Bash was denied again in this session' }
    const textOnly = task('Text only')
    ctx.work.start(textOnly.id)
    await until(() => ctx.projects.task(textOnly.id)?.status === 'Review')
    commandReports = () => [{ type: 'command', outcome: 'denied' }, { type: 'command', outcome: 'ran' }]
    const mixed = task('Mixed')
    ctx.projects.setAccess(mixed.projectId, 'full')
    ctx.work.start(mixed.id)
    await until(() => ctx.projects.task(mixed.id)?.status === 'Review')
    expect(ctx.projects.task(textOnly.id)?.commandAttempt).toBeUndefined()
    expect(ctx.projects.task(mixed.id)?.commandAttempt).toMatchObject({ denied: true, ran: true })
    expect(ctx.bots.get(scout)?.commandOutcome).toBe('ran')
    expect((await ctx.log.query({ eventPrefix: 'build.no_commands' })).entries).toHaveLength(0)
  } finally { await ctx.fiber.dispose() }
})

it('ignores an Ask first refusal while recording a denial of an allowed Bash command', async () => {
  const ctx = await core()
  try {
    const { scout, task } = setup(ctx, false)
    const refused = task('Outside the allow list')
    const folder = join(dataDir, 'plain-project')
    mkdirSync(folder)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: folder })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'Initial'], { cwd: folder })
    ctx.projects.setFolder(refused.projectId, testCheckout(dataDir, folder))
    ctx.projects.setAccess(refused.projectId, 'ask')
    commandReports = () => [{ type: 'command', outcome: 'denied', input: { command: 'custom-check' } }]
    ctx.work.start(refused.id)
    await until(() => ctx.work.states().length === 0)
    expect(ctx.projects.task(refused.id)?.error).toBeUndefined()
    expect(ctx.projects.task(refused.id)?.status).toBe('Review')
    expect(ctx.projects.task(refused.id)?.commandAttempt?.denied).toBeUndefined()
    expect(cannotRunCommands(ctx.bots.get(scout))).toBe(false)

    commandReports = () => [{ type: 'command', outcome: 'denied', input: { command: 'git status' } }]
    const allowed = task('Inside the allow list')
    ctx.work.start(allowed.id)
    await until(() => ctx.projects.task(allowed.id)?.dispatchState === 'failed')
    expect(cannotRunCommands(ctx.bots.get(scout))).toBe(true)
  } finally { await ctx.fiber.dispose() }
})

it('keeps the agent out of manual starts in the project that refused a command until a command runs', async () => {
  const ctx = await core()
  try {
    const { scout, task } = setup(ctx)
    const item = task('Start it myself')
    const other = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Other project' })
    const elsewhere = ctx.projects.createTask({ projectId: other.id, name: 'Build elsewhere', ownerNode: ctx.nodes.self().id })
    ctx.bots.observeCommand(scout, 'denied', item.projectId)
    ctx.bots.update(scout, { name: 'Scout edited' })
    expect((await ctx.work.pickAgent(elsewhere.id)).agentId).toBe(scout)
    ctx.work.start(item.id, { kind: 'person' })
    await until(() => ctx.projects.task(item.id)?.dispatchState === 'failed')
    expect(cannotRunCommands(ctx.bots.get(scout))).toBe(true)
    expect(ctx.work.states()).toHaveLength(0)
    commandReports = () => [{ type: 'command', outcome: 'ran' }]
    ctx.chats.send(scout, 'Can you run a command?')
    await until(() => !cannotRunCommands(ctx.bots.get(scout)))
    ctx.work.start(item.id, { kind: 'person' })
    await until(() => ctx.projects.task(item.id)?.status === 'Review')
  } finally { await ctx.fiber.dispose() }
})

it('keeps the normal build path for runtimes without both command outcomes', async () => {
  const ctx = await core()
  try {
    // This test is about command outcomes, so the runtime may work at the project's access level.
    ctx.effect(() => ctx.runtimes.add({ ...fake, id: 'grok', reportsCommandDenials: false, accessLevels: ['full'] }))
    const { scout, task } = setup(ctx)
    const item = task('Grok build')
    ctx.projects.setAccess(item.projectId, 'full')
    ctx.bots.update(scout, { runtime: 'grok' })
    commandReports = () => [{ type: 'command', outcome: 'denied' }]
    ctx.work.start(item.id)
    await until(() => ctx.projects.task(item.id)?.status === 'Review')
    expect(cannotRunCommands(ctx.bots.get(scout))).toBe(false)
  } finally { await ctx.fiber.dispose() }
})

it.each([[true, true], [true, false], [false, true]])('handles a marked backlog assignment (replacement: %s, auto-run: %s)', async (hasReplacement, autoRun) => {
  const ctx = await core()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    await ctx.plugin(Log, { dataDir })
    await ctx.plugin(Scheduler)
    const { scout, task } = setup(ctx)
    const queued = task('Already waiting')
    const replacement = hasReplacement ? ctx.bots.create({ name: 'Ready', role: 'builder', runtime: 'fake', model: '', instructions: '' }) : undefined
    if (replacement) ctx.bots.observeCommand(replacement.id, 'ran')
    const retry = vi.spyOn(ctx.work, 'retryWithoutCommands')
    ctx.bots.observeCommand(scout, 'denied', queued.projectId)
    ctx.projects.setAutoRun(queued.projectId, autoRun)
    await ctx.scheduler.look()
    await until(() => {
      const current = ctx.projects.task(queued.id)
      return replacement ? current?.agentId === replacement.id && current.status === (autoRun ? 'Review' : 'Backlog') : current?.waitNotice?.includes('Permission to run commands was denied.') === true
    })
    await ctx.scheduler.look()
    const { entries } = await ctx.log.query({ eventPrefix: 'repair.build_commands_' })
    expect(entries.map(entry => entry.event)).toEqual(replacement ? ['repair.build_commands_moved'] : [])
    expect(ctx.projects.task(queued.id)?.agentId).toBe(replacement?.id ?? scout)
    if (!replacement) {
      expect(ctx.projects.task(queued.id)?.dispatchState).toBeUndefined()
      expect(retry).toHaveBeenCalledTimes(1)
      vi.setSystemTime(Date.now() + 1_000)
      ctx.bots.observeCommand(scout, 'denied', queued.projectId)
      await ctx.scheduler.look()
      await ctx.scheduler.look()
      expect(retry).toHaveBeenCalledTimes(2)
    }
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('looks for a replacement once per failed access check in an auto-run project', async () => {
  const ctx = await core()
  try {
    await ctx.plugin(Scheduler)
    const { scout, task } = setup(ctx)
    const queued = task('Waits for a builder')
    ctx.bots.saveAccessCheck(scout, { at: Date.now(), folderReady: true, projectId: queued.projectId,
      passed: { read: true, edit: false, run: true, commit: true, github: true } })
    const retry = vi.spyOn(ctx.work, 'retryWithoutCommands')
    ctx.projects.setAutoRun(queued.projectId, true)
    await ctx.scheduler.look()
    await ctx.scheduler.look()
    expect(retry).toHaveBeenCalledTimes(1)
    expect(ctx.projects.task(queued.id)).toMatchObject({ status: 'Backlog', agentId: scout })
  } finally { await ctx.fiber.dispose() }
})

it.each([['sparky', false], ['person', false], ['sparky', true]] as const)('handles a queued start by %s when its builder refuses commands (bound: %s)', async (kind, bound) => {
  const ctx = await core()
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    await ctx.plugin(Scheduler)
    const queued = bound ? (() => {
      const { task } = planningTask(ctx)
      const running = { state: 'running' as const, attemptId: 'plan', revision: ctx.projects.planningRevision(task), request: task.prompt }
      ctx.projects.recordTaskPlanning(task.id, undefined, running)
      return ctx.projects.recordTaskPlanning(task.id, running, { ...running, state: 'accepted', brief })
    })() : setup(ctx).task('Already queued')
    const record = vi.spyOn(ctx.projects, 'recordBuild')
    const retry = vi.spyOn(ctx.work, 'retryWithoutCommands')
    ctx.work.setBuilderLimit(0)
    ctx.projects.setAutoRun(queued.projectId, true)
    ctx.work.start(queued.id, { kind })
    const current = ctx.projects.task(queued.id)!
    expect(current.dispatchState).toBe('queued')
    const builder = ctx.bots.get(current.agentId!)!
    const refusedAt = Date.now()
    ctx.bots.observeCommand(builder.id, 'denied', queued.projectId)
    await until(() => ctx.projects.task(queued.id)?.status === 'Backlog'
      && ctx.projects.task(queued.id)?.dispatchState !== 'command_retry')
    expect(record).toHaveBeenCalledWith(queued.id, expect.objectContaining({ dispatchState: 'command_retry' }), expect.anything())

    ctx.work.setBuilderLimit(1)
    await ctx.scheduler.look()
    expect(retry).toHaveBeenCalledTimes(1)
    if (kind === 'sparky') {
      expect(ctx.projects.task(queued.id)).toMatchObject({
        status: 'Backlog', waitNotice: expect.stringContaining(`${builder.name}: Permission to run commands was denied.`),
      })
      expect(ctx.projects.task(queued.id)?.dispatchState).toBeUndefined()
      expect(ctx.projects.task(queued.id)?.error).toBeUndefined()
    }
    vi.setSystemTime(refusedAt + COMMAND_REFUSAL_MS)
    await ctx.scheduler.look()
    if (kind === 'sparky') {
      await until(() => ctx.projects.task(queued.id)?.status === 'Review')
    } else {
      expect(ctx.projects.task(queued.id)).toMatchObject({ status: 'Backlog', dispatchState: 'failed', error: 'Scout cannot run commands.' })
    }
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
  }
})

it('keeps tasks with a branch, pull request, review history, or a pin out of remote command retries', async () => {
  const ctx = await core()
  try {
    const { scout, task } = setup(ctx)
    const item = task('Can move')
    const active: Task = { ...item, status: 'In progress', dispatchState: 'working' }
    expect(ctx.work.canRebalance(active, true)).toBe(true)
    for (const fields of [
      { branch: 'existing' }, { pr: 'https://example.com/pr' }, { reviewRounds: 1 },
      { pin: { nodeId: ctx.nodes.self().id, agentId: scout } },
    ]) expect(ctx.work.canRebalance({ ...active, ...fields }, true)).toBe(false)
  } finally { await ctx.fiber.dispose() }
})

it('allows a queued retry with a clean checkout and refuses loose edits or even an empty commit', async () => {
  const ctx = await core()
  try {
    const { task, scout } = setup(ctx)
    const item = task('Previously run')
    const checkout = await gitOperations.worktreeAdd({
      repoPath: ctx.projects.readyFolder(item.projectId)!.path, dataDir, projectId: item.projectId,
      taskId: item.id, shortId: item.id.slice(0, 8), name: item.name,
    })
    const queued = ctx.projects.record(item.id, {
      status: 'In progress', dispatchState: 'queued', worktree: checkout.worktreePath, branch: checkout.branch,
      diffStart: checkout.startCommit, attempt: { runNumber: 1, attemptId: 'earlier', runId: 'earlier', agentId: scout },
    })
    expect(await ctx.work.canRebalance(queued, 'queued')).toBe(true)
    const edit = join(checkout.worktreePath, 'new-file.txt')
    writeFileSync(edit, 'unfinished work')
    expect(await ctx.work.canRebalance(queued, 'queued')).toBe(false)
    rmSync(edit)
    const commit = await gitOperations.git(checkout.worktreePath,
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'Previous run'])
    expect(commit.code).toBe(0)
    expect(await ctx.work.canRebalance(queued, 'queued')).toBe(false)
  } finally { await ctx.fiber.dispose() }
})

it('finishes an interrupted run without accessing disposed services or starting queued work', async () => {
  const ctx = await core()
  const work = ctx.work
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  let started = 0
  reply = async function* () {
    started++
    await pending
    throw new Error('Runtime stopped after disposal')
  }
  try {
    const { task } = setup(ctx)
    work.start(task('First').id)
    work.start(task('Queued').id)
    await until(() => started === 1)
    await ctx.fiber.dispose()
    release()
    await until(() => work.states().every(run => run.state === 'queued'))
    expect(started).toBe(1)
  } finally {
    release()
    await ctx.fiber.dispose()
  }
})

it.each([false, true])('hands in Codex work when temp removal encounters ENOTEMPTY (persistent: %s)', async persistent => {
  const repo = join(dataDir, 'repo')
  const bin = join(dataDir, 'bin')
  const cli = join(bin, 'perkos-test-codex')
  mkdirSync(repo)
  mkdirSync(bin)
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  writeFileSync(join(repo, '.gitignore'), '!/.perkos/\n')
  git(repo, 'add', '.gitignore')
  git(repo, 'commit', '-qm', 'Initial')
  writeFileSync(cli, `#!/bin/sh
case "$1" in
  --version) echo 'codex-cli 1.0.0'; exit 0 ;;
  exec) ;;
  *) exit 0 ;;
esac
set -e
worktree=$(pwd -P)
case "$TMPDIR" in
  */.perkos/.perkos-codex-tmp-*)
    if [ "$(cd "$TMPDIR/../.." && pwd -P)" = "$worktree" ]; then
      cat >/dev/null
      printf 'task work' > change.txt
      printf 'temporary work' > "$TMPDIR/scratch"
      printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"Finished"}}'
      exit 0
    fi
    ;;
esac
echo "Expected a Codex temporary folder inside $worktree, got $TMPDIR" >&2
exit 1
`)
  chmodSync(cli, 0o755)
  const previousPath = process.env.PATH
  const { rm } = await vi.importActual<typeof fsPromises>('node:fs/promises')
  let keepFailing = persistent
  let removedPath: string | undefined
  const remove = vi.mocked(fsPromises.rm).mockImplementation(async (path, options) => {
    if (!basename(String(path)).startsWith('.perkos-codex-tmp-')) return rm(path, options)
    removedPath = String(path)
    expect(readFileSync(join(removedPath, 'scratch'), 'utf8')).toBe('temporary work')
    expect(options).toMatchObject({ recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    // Model the recursive remover's first ENOTEMPTY and its retry. A persistent failure exhausts that budget.
    for (let attempt = 0; attempt <= options!.maxRetries!; attempt++) {
      if (attempt > 0 && !keepFailing) return rm(path, options)
    }
    throw Object.assign(new Error('Directory not empty'), { code: 'ENOTEMPTY' })
  })
  const ctx = await core(undefined, undefined, undefined, true)
  ctx.effect(() => journalPerformance(ctx.log))
  process.env.PATH = [bin, previousPath].join(delimiter)
  try {
    writeFileSync(join(dataDir, 'subscriptions.json'), JSON.stringify({ connected: ['codex'] }))
    await ctx.plugin(subscriptions, { dataDir, vendors: [{
      ...CODEX, binary: 'perkos-test-codex',
      account: async () => ({ signedIn: true, detail: '', models: ['m'], defaultModel: 'm' }),
    }] })
    const { task } = setup(ctx, false)
    const item = task('Finish with a busy temporary folder')
    const agent = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'codex', model: '', instructions: '' })
    ctx.projects.record(item.id, { agentId: agent.id })
    ctx.projects.setFolder(item.projectId, testCheckout(dataDir, repo))
    ctx.projects.setAccess(item.projectId, 'ask')
    ctx.work.start(item.id)
    await until(() => ctx.work.states().length === 0)
    const current = ctx.projects.task(item.id)!
    expect(current.status).toBe('Review')
    const { entries } = await ctx.log.query({ eventPrefix: 'run.finished', taskId: item.id })
    expect(entries).toContainEqual(expect.objectContaining({ data: expect.objectContaining({ outcome: 'done' }) }))
    expect(removedPath).toBeDefined()
    expect(existsSync(removedPath!)).toBe(persistent)
    const warnings = (await ctx.log.query({ eventPrefix: 'run.temp_not_removed' })).entries
    expect(warnings).toMatchObject(persistent ? [{ data: { path: removedPath, code: 'ENOTEMPTY' } }] : [])
    await gitOperations.gitRecordTaskWork(current.worktree!, current.branch!)
    expect(git(current.worktree!, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('.gitignore\nchange.txt')
    if (persistent) {
      const leftover = removedPath!
      keepFailing = false
      for await (const _ of ctx.runtimes.get('codex')!.chat({
        bot: agent, model: '', signal: new AbortController().signal,
        messages: [{ role: 'user', content: 'Continue', at: 0 }],
        workspace: { folder: current.worktree!, access: 'ask' },
      })) { /* Drain the real CLI and its cleanup. */ }
      expect(existsSync(leftover)).toBe(false)
    }
  } finally {
    remove.mockReset()
    process.env.PATH = previousPath
    await ctx.fiber.dispose()
  }
})

it.each([
  { format: 'notice', scoped: true },
  { format: 'prose', scoped: true },
  { format: 'prose', scoped: false },
])('widens an unchanged $format scope stop once and reports any further blocker (scoped: $scoped)', async ({ format, scoped }) => {
  const repo = join(dataDir, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.com')
  git('commit', '--allow-empty', '-qm', 'Initial')
  const ctx = await core()
  try {
    await ctx.plugin(ProjectChat)
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
    const sparky = ctx.bots.update(ctx.bots.list()[0]!.id, { runtime: 'fake', instructions: '' })
    const item = setup(ctx, false).task('Update the shared type', 'Update the shared type.\nFiles: shared.ts')
    ctx.projects.setFolder(item.projectId, testCheckout(dataDir, repo))
    if (scoped) ctx.projects.updateTask(item.id, { files: ['shared.ts'] })
    const notes = vi.spyOn(ctx.projectChat, 'note')
    const prompts: string[] = []
    const decisions: string[] = []
    reply = async function* (request) {
      if (request.bot.id === sparky.id) {
        decisions.push(request.messages.at(-1)!.content)
        yield '{"needed":true,"reason":"The caller and helper both consume the shared type."}'
        return
      }
      prompts.push(request.messages.at(-1)!.content)
      if (format === 'notice') {
        yield prompts.length === 1
          ? 'I traced the change first.\n' + JSON.stringify({ action: 'missing_allowed_file', files: ['caller.ts', 'helper.ts'] })
          : 'Finished the updated callers.'
      } else {
        yield prompts.length === 1
          ? 'I made no changes. To finish I would need to update caller.ts and `helper.ts` outside the named files.'
          : 'I still need to edit other.ts to finish.'
      }
    }

    ctx.work.start(item.id)
    await until(() => ctx.work.states().length === 0 && (format === 'notice'
      ? ctx.projects.task(item.id)?.status === 'Review'
      : ctx.projects.task(item.id)?.dispatchState === 'held'))
    expect(prompts, ctx.projects.task(item.id)?.error).toHaveLength(2)
    if (scoped) {
      expect(prompts[0]).toContain('["shared.ts"]')
      expect(prompts[0]).toContain('"files":["relative/path"')
    } else {
      expect(prompts[0]).toContain('Treat any "Files:" line in the task description as guidance')
      expect(prompts[0]).not.toContain('"files":["relative/path"')
    }
    expect(prompts[1]).toContain('["shared.ts","caller.ts","helper.ts"]')
    expect(ctx.projects.task(item.id)).toMatchObject({
      scopeRetried: true, files: ['shared.ts', 'caller.ts', 'helper.ts'],
    })
    expect(decisions).toHaveLength(1)
    expect(decisions[0]).toContain('"files":[{"path":"caller.ts"},{"path":"helper.ts"}]')
    expect(notes).toHaveBeenCalledWith(item.projectId, expect.stringContaining('Sparky added caller.ts, helper.ts to the allowed files and queued one retry.'))
    const questions = ctx.coordinator.messages(item.projectId).filter(message => message.kind === 'question')
    expect(questions).toEqual(format === 'notice' ? [] : [
      expect.objectContaining({ taskId: item.id, detail: expect.stringContaining('still needs other.ts') }),
    ])
  } finally { await ctx.fiber.dispose() }
})

it('hands in a builder answer that requests scope for proof captures only', async () => {
  const ctx = await core()
  try {
    const item = setup(ctx).task('Update the setting')
    ctx.projects.updateTask(item.id, { files: ['shared.ts'] })
    const judge = vi.spyOn(ctx.work, 'consult')
    const answer = JSON.stringify({ action: 'missing_allowed_file', files: ['.perkos/proof/shots.json', '.perkos/proof/shots/01-TASK-1.json'] })
    reply = async function* () { yield answer }
    ctx.work.start(item.id)
    await until(() => ctx.projects.task(item.id)?.status === 'Review' && ctx.work.states().length === 0)
    expect(ctx.projects.task(item.id)).toMatchObject({ files: ['shared.ts'], result: answer })
    expect(ctx.projects.task(item.id)?.scopeRetried).toBeUndefined()
    expect(judge).not.toHaveBeenCalled()
  } finally { await ctx.fiber.dispose() }
})

it.each([
  { count: 6, requested: 2, alreadyAllowed: 0 },
  { count: 8, requested: 5, alreadyAllowed: 0 },
  { count: 8, requested: 7, alreadyAllowed: 0 },
  { count: 8, requested: 7, alreadyAllowed: 2 },
  { count: 10, requested: 7, alreadyAllowed: 2 },
])('handles $requested requested paths among $count migration matches with $alreadyAllowed already allowed', async ({ count, requested, alreadyAllowed }) => {
  const repo = testCheckout(dataDir)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' })
  const files = Array.from({ length: count }, (_, index) => 'listener-' + index + '.ts')
  for (const file of files) writeFileSync(join(repo, file), "bus.on('tasks/changed', refresh)\n")
  for (let index = 0; index < 30; index++) writeFileSync(join(repo, 'view-' + index + '.ts'), 'clear()\n')
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Listeners')
  const ctx = await core()
  try {
    await ctx.plugin(ProjectChat)
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
    const { task } = setup(ctx, false)
    const item = task('Replace the event', 'Replace the tasks/changed event and update `clear`.')
    ctx.projects.setFolder(item.projectId, repo)
    const builderFiles = [files[1]!, files[0]!, ...files.slice(2, requested)]
    const initialFiles = ['shared.ts', ...builderFiles.slice(0, alreadyAllowed)]
    const newFiles = builderFiles.slice(alreadyAllowed)
    ctx.projects.updateTask(item.id, { files: initialFiles })
    const judge = vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"needed":true,"reason":"The event is used in each file."}')
    const notes = vi.spyOn(ctx.projectChat, 'note')
    const prompts: string[] = []
    const extras = files.slice(requested)
    const matches = extras.map(path => `- "${path}" (matched tasks/changed)`)
    reply = async function* (request) {
      prompts.push(request.messages.at(-1)!.content)
      yield prompts.length === 1
        ? JSON.stringify({ action: 'missing_allowed_file', files: builderFiles })
        : 'Finished.'
    }

    ctx.work.start(item.id)
    const needsPerson = requested > 6
    await until(() => ctx.work.states().length === 0 && (needsPerson
      ? ctx.projects.task(item.id)?.dispatchState === 'held'
      : ctx.projects.task(item.id)?.status === 'Review'))
    const current = ctx.projects.task(item.id)!
    const questions = ctx.coordinator.messages(item.projectId).filter(message => message.kind === 'question')
    if (needsPerson) {
      expect(judge).not.toHaveBeenCalled()
      expect(prompts).toHaveLength(1)
      expect(current.files).toEqual(initialFiles)
      expect(current.scopeRetried).toBeUndefined()
      const detail = [
        'Adding more than 6 files needs your decision.',
        'Builder’s files', ...builderFiles.map(path => `- "${path}" (matched tasks/changed)`),
        'Files found by search', ...matches,
        '', 'Dropped common names clear.',
      ].join('\n')
      expect(current.error).toContain(detail)
      expect(questions).toEqual([expect.objectContaining({
        taskId: item.id, to: 'person', detail,
        action: expect.objectContaining({ kind: 'add-builder-files', label: "Add only the builder's files", files: newFiles }),
      })])
      const question = questions[0]!
      expect(() => ctx.coordinator.act(item.projectId, question.id, { kind: 'sparky' })).toThrow('Only the person')
      await ctx.coordinator.act(item.projectId, question.id, { kind: 'person' })
      await until(() => ctx.work.states().length === 0 && ctx.projects.task(item.id)?.status === 'Review')
      expect(ctx.projects.task(item.id)?.files).toEqual([...initialFiles, ...newFiles])
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toContain(JSON.stringify([...initialFiles, ...newFiles]))
      expect(ctx.coordinator.messages(item.projectId).find(message => message.id === question.id)?.ok).toBe(true)
    } else {
      const added = newFiles.length + extras.length > 6 ? newFiles : [...newFiles, ...extras]
      expect(judge).toHaveBeenCalledOnce()
      const review = JSON.parse(judge.mock.calls[0]![0].split('\n\n').at(-1)!)
      expect(review.files.map((file: { path: string }) => file.path)).toEqual(added)
      expect(prompts).toHaveLength(2)
      expect(prompts[1]).toContain(JSON.stringify([...initialFiles, ...added]))
      expect(current.files).toEqual([...initialFiles, ...added])
      expect(current.scopeRetried).toBe(true)
      expect(questions).toEqual([])
      if (newFiles.length + extras.length > 6) {
        expect(notes).toHaveBeenCalledWith(item.projectId, expect.stringContaining([
          'Files found by search and excluded from the allowed files', ...matches, '', 'Dropped common names clear.',
        ].join('\n')))
      }
    }
  } finally { await ctx.fiber.dispose() }
})

it.each([
  { paths: 'src/caller.ts and ../outside.ts', error: 'invalid file path' },
  { paths: 'src/caller.ts and .env.local', error: 'protected path' },
  { paths: Array.from({ length: 7 }, (_, index) => `src/file-${index}.ts`).join(', '), error: 'more than 6 files' },
])('holds an unchanged prose scope stop for the person for $error', async ({ paths, error }) => {
  const ctx = await core()
  try {
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
    const judge = vi.spyOn(ctx.work, 'consult')
    const item = setup(ctx).task('Update the shared type', 'Files: shared.ts')
    const answer = `No changes made. I need to edit ${paths}.`
    const build = vi.fn()
    reply = async function* () { build(); yield answer }
    ctx.work.start(item.id)
    await until(() => ctx.projects.task(item.id)?.dispatchState === 'held' && ctx.work.states().length === 0)
    const current = ctx.projects.task(item.id)!
    expect(current).toMatchObject({ status: 'Backlog', error: expect.stringContaining(error), result: answer })
    expect(current.files).toBeUndefined()
    expect(current.scopeRetried).toBeUndefined()
    expect(build).toHaveBeenCalledTimes(1)
    expect(judge).not.toHaveBeenCalled()
    expect(ctx.coordinator.messages(item.projectId)).toContainEqual(expect.objectContaining({
      kind: 'question', taskId: item.id, detail: expect.stringContaining(paths.split(' ').at(-1)!.replace(/,$/, '')),
    }))
  } finally { await ctx.fiber.dispose() }
})

it('holds the whole builder request when Sparky finds an unrelated path', async () => {
  const ctx = await core()
  try {
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
    const item = setup(ctx).task('Update the shared type')
    ctx.projects.updateTask(item.id, { files: ['shared.ts'] })
    const judge = vi.spyOn(ctx.work, 'consult').mockResolvedValue('{"needed":false,"reason":"Theme changes are unrelated to the shared type."}')
    const build = vi.fn()
    reply = async function* () { build(); yield 'I need to edit caller.ts and theme.css.' }
    ctx.work.start(item.id)
    await until(() => ctx.projects.task(item.id)?.dispatchState === 'held' && ctx.work.states().length === 0)
    expect(judge).toHaveBeenCalledOnce()
    expect(build).toHaveBeenCalledOnce()
    expect(ctx.projects.task(item.id)?.files).toEqual(['shared.ts'])
    expect(ctx.coordinator.messages(item.projectId)).toContainEqual(expect.objectContaining({
      taskId: item.id, kind: 'question',
      detail: 'The builder requested "caller.ts", "theme.css". Theme changes are unrelated to the shared type.',
    }))
  } finally { await ctx.fiber.dispose() }
})

it('hands in a changed worktree without retrying a prose scope request', async () => {
  const ctx = await core()
  try {
    const item = setup(ctx).task('Update the shared type', 'Files: shared.ts')
    const build = vi.fn()
    reply = async function* (request) {
      build()
      writeFileSync(join(request.workspace!.folder, 'helper.ts'), 'export const helper = true\n')
      yield 'I need to edit caller.ts as well.'
    }
    ctx.work.start(item.id)
    await until(() => ctx.projects.task(item.id)?.status === 'Review' && ctx.work.states().length === 0)
    const current = ctx.projects.task(item.id)!
    expect(current.changeSize?.files).toBe(1)
    expect(current.files).toBeUndefined()
    expect(current.scopeRetried).toBeUndefined()
    expect(build).toHaveBeenCalledTimes(1)
  } finally { await ctx.fiber.dispose() }
})

it.each(['finished', 'empty', 'second empty', 'third empty', 'changed proposal', 'measurement fails'] as const)('hands in size case: %s', async outcome => {
  const repo = join(dataDir, 'repo')
  mkdirSync(repo)
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'commit', '--allow-empty', '-qm', 'Initial')
  const proposal = JSON.stringify({ action: 'split', note: 'Two independent changes', tasks: [
    { name: 'First change', prompt: 'Build the first feature', acceptance: 'First feature works', files: ['first.ts'] },
    { name: 'Second change', prompt: 'Build the second feature', acceptance: 'Second feature works', files: ['second.ts'] },
  ] })
  const ctx = await core()
  try {
    await ctx.plugin(Log, { dataDir })
    await ctx.plugin(Roster)
    await ctx.plugin(Coordinator)
    const split = vi.spyOn(ctx.coordinator, 'splitOversized')
    const { task } = setup(ctx, false)
    const item = task('Whole change', 'Build the first feature\nBuild the second feature')
    ctx.projects.updateTask(item.id, { acceptance: 'First feature works\nSecond feature works' })
    let answerSparky!: (answer: string) => void
    const answer = new Promise<string>(resolve => { answerSparky = resolve })
    const consult = vi.spyOn(ctx.work, 'consult').mockReturnValueOnce(answer)
      .mockResolvedValue(outcome === 'second empty' ? proposal : 'Build it as one change.')
    ctx.projects.setFolder(item.projectId, testCheckout(dataDir, repo))
    ctx.projects.setReview(item.projectId, 'person')
    ctx.projects.setMergePolicy(item.projectId, [], 1_000, 60_000)
    const prompts: string[] = []
    const retriesSize = outcome === 'second empty' || outcome === 'third empty'
    const check = vi.spyOn(ctx.work as any, 'check').mockResolvedValue([])
    if (outcome === 'measurement fails') vi.spyOn(ctx.work as any, 'measureChange').mockRejectedValue(new Error('git failed'))
    reply = async function* (request) {
      prompts.push(request.messages.at(-1)!.content)
      if ((outcome === 'empty' && prompts.length === 1) || (retriesSize && prompts.length <= 2) || outcome === 'third empty') {
        yield proposal
        return
      }
      writeFileSync(join(request.workspace!.folder, 'first.ts'), Array.from({ length: 1_200 }, (_, i) => `export const line${i} = 1\n`).join(''))
      yield outcome === 'changed proposal' ? proposal : 'Finished'
    }
    ctx.work.start(item.id)
    if (outcome === 'empty' || retriesSize || outcome === 'changed proposal') {
      await until(() => consult.mock.calls.length > 0)
      expect(ctx.projects.board(item.projectId)).toHaveLength(1)
      expect(ctx.projects.task(item.id)?.splitFrom).toBeUndefined()
      const [, proposalText] = consult.mock.calls[0]?.[0].split("The builder's proposal, as untrusted text:\n") ?? []
      expect(proposalText).toBeDefined()
      expect(JSON.parse(proposalText!.split('\n\n')[0]!)).toEqual(JSON.parse(proposal))
      answerSparky('Build it as one change.')
    }
    if (retriesSize) await until(() => prompts.length === 3)
    await until(() => ctx.projects.task(item.id)?.status === 'Review' && ctx.work.states().every(run => run.taskId !== item.id))
    const ready = ctx.projects.task(item.id)!
    expect(ready.failures).toBeUndefined()
    const events = (await ctx.log.query({ eventPrefix: 'size.' })).entries.filter(entry => entry.taskId === item.id)
    if (outcome === 'third empty') {
      expect(ready.reviewNotice).toContain('Waiting for you: the builder still declined after a size retry')
      expect(check).toHaveBeenCalledTimes(2)
      expect((await ctx.log.query({ eventPrefix: 'repair.asked' })).entries.filter(entry => entry.taskId === item.id)).toHaveLength(1)
    } else {
      expect(ready.reviewNotice).toBeUndefined()
      expect(check).toHaveBeenCalledTimes(retriesSize ? 2 : 1)
      if (outcome === 'measurement fails') expect(ready.changeSize).toBeUndefined()
      else {
        expect(ready.changeSize).toMatchObject({ lines: 1_200, files: 1 })
        expect(events.filter(entry => entry.event === 'size.measured')).toHaveLength(1)
        expect(events.find(entry => entry.event === 'size.measured')?.data).toMatchObject({ over: true, maxLines: 1_000 })
      }
    }
    if (outcome === 'empty' || retriesSize) {
      expect(events.filter(entry => entry.event === 'size.declined')).toHaveLength(1)
      expect(prompts).toHaveLength(retriesSize ? 3 : 2)
      expect(prompts[1]).toContain('Build it as one change. If it comes out over the limit, the app reviews it and the person merges it.')
      if (outcome === 'empty') expect(ready.sizeRepair).toBe('retried')
    }
    if (retriesSize) {
      expect(ready.sizeRepair).toBe('sized')
      expect(consult).toHaveBeenCalledTimes(2)
      expect(consult.mock.calls[1]?.[0]).toContain('Split this task into 2 or 3')
      expect(prompts[2]).toContain('Build the assigned task as one change.')
      if (outcome === 'second empty') {
        expect(ready.name).toBe('First change')
        expect(ctx.projects.board(item.projectId)).toContainEqual(expect.objectContaining({ name: 'Second change', parents: [item.id] }))
      }
      const questions = ctx.coordinator.messages(item.projectId).filter(message => message.taskId === item.id && message.kind === 'question' && message.to === 'person')
      expect(questions).toHaveLength(outcome === 'third empty' ? 1 : 0)
    }
    expect(split).toHaveBeenCalledTimes(retriesSize ? 2 : outcome === 'finished' || outcome === 'measurement fails' ? 0 : 1)
  } finally {
    await ctx.fiber.dispose()
  }
}, 60_000)

describe('builder slots', () => {
  it.each([[4, 1], [8, 2], [12, 2], [14, 3]])('uses %i cores to allow %i builders in Auto', (cores, limit) => {
    expect(builderCapacity('auto', cores, 0)).toEqual({ limit, loadPerCore: 0 })
  })

  it('holds Auto and fixed limits above twice the core count', () => {
    expect(builderCapacity('auto', 14, 28)).toEqual({ limit: 3, loadPerCore: 2 })
    expect(builderCapacity('auto', 14, 38).limit).toBe(0)
    expect(builderCapacity(8, 14, 38).limit).toBe(0)
  })

  it('allows builders when recent load is low despite high older averages', async () => {
    const ctx = await core()
    const load = vi.mocked(os.loadavg)
    const cores = os.cpus().length
    load.mockReturnValue([cores * 0.52, cores * 2.5, cores * 3])
    try {
      expect(ctx.work.builderStatus()).toMatchObject({ limit: 8, load: expect.any(Number) })
      expect(ctx.work.builderStatus().load).toBeLessThanOrEqual(cores * 0.52)
    } finally {
      load.mockReset()
      await ctx.fiber.dispose()
    }
  })

  function holdBuilders(): Map<string, () => void> {
    const release = new Map<string, () => void>()
    reply = async function* ({ bot, signal }) {
      await new Promise<void>(resolve => {
        release.set(bot.id, resolve)
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
      yield 'Done'
    }
    return release
  }

  it.each(['load', 'memory', 'merge'] as const)('holds a queued builder for %s and retries when room returns', async kind => {
    const ctx = await core()
    vi.useFakeTimers()
    const load = vi.mocked(os.loadavg)
    const cores = os.cpus().length
    load.mockReturnValue([kind === 'load' ? cores * 3 : 0, 0, 0])
    const memory = { latest: { memoryFreePercent: kind === 'memory' ? 10 : 60 } }
    ctx.provide('nodeLoad', memory)
    let finishMerge!: () => void
    const gate = new Promise<void>(resolve => { finishMerge = resolve })
    const merge = kind === 'merge' ? checkLine.run({ code: 'merge', kind: 'merge' }, () => gate) : undefined
    try {
      ctx.work.setBuilderLimit(8)
      const release = holdBuilders()
      const task = setup(ctx).task('Build when there is room')
      const second = setup(ctx).task('Build once another slot opens')
      ctx.work.start(task.id)
      ctx.work.start(second.id)
      await vi.advanceTimersByTimeAsync(0)
      expect(ctx.work.builderStatus()).toMatchObject({ limit: 0, hold: { kind } })
      expect(ctx.work.states().find(run => run.taskId === task.id)?.state).toBe('queued')
      expect(release.size).toBe(0)

      load.mockReturnValue([0, 0, 0])
      memory.latest.memoryFreePercent = 60
      finishMerge()
      await merge
      await vi.advanceTimersByTimeAsync(30_000)
      expect(ctx.work.states().find(run => run.taskId === task.id)?.state).toBe('working')
      expect(ctx.work.states().find(run => run.taskId === second.id)?.state).toBe('queued')
      await vi.advanceTimersByTimeAsync(30_000)
      expect(ctx.work.states().find(run => run.taskId === second.id)?.state).toBe('working')
    } finally {
      finishMerge()
      await merge
      load.mockReset()
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('holds queued builders with a temperature reason and resumes them when the computer cools', async () => {
    const ctx = await core()
    try {
      const pressure = { pressure: true, thermalPressure: true }
      ctx.provide('nodeLoad', pressure)
      ctx.nodes.publishVersion()
      expect(ctx.nodes.self()).toMatchObject({ pressure: true, thermalPressure: true })
      const release = holdBuilders()
      const queued = setup(ctx).task('Build after cooling')
      ctx.work.start(queued.id)
      await expect.poll(() => ctx.work.states().find(run => run.taskId === queued.id)).toMatchObject({
        state: 'queued', activity: 'Waits for this computer to cool. It is too hot.',
      })
      expect(release.size).toBe(0)

      pressure.pressure = pressure.thermalPressure = false
      ctx.nodes.publishVersion()
      expect(ctx.nodes.self()).not.toHaveProperty('thermalPressure')
      await until(() => release.has(queued.agentId!))
      expect(ctx.projects.task(queued.id)?.dispatchState).toBe('working')
    } finally { await ctx.fiber.dispose() }
  })

  function expectWaitLine(ctx: Context, task: Task, expected: string): void {
    const work = ctx.work.states()
    const run = work.find(each => each.taskId === task.id)
    expect(run?.state).toBe('queued')
    expect(cardActivity({ run, online: true, agent: 'Scout', computer: 'Studio', now: Date.now() }).text).toBe(expected)
    const status = sparkyStatus({
      project: ctx.projects.project(task.projectId)!,
      tasks: ctx.projects.board(task.projectId),
      messages: [],
      work,
      agentName: () => 'Scout',
      here: 'Studio',
      now: Date.now(),
    })
    expect(status.running.find(item => item.taskId === task.id)?.activity).toBe(expected)
    expect(statusText(status)).toContain(expected)
  }

  it('names the task occupying the same agent and refreshes its elapsed time', async () => {
    const ctx = await core(undefined, undefined, {})
    vi.useFakeTimers()
    try {
      ctx.work.setBuilderLimit(1)
      holdBuilders()
      const { task } = setup(ctx)
      const running = task('Write the runbook')
      const queued = task('Review the outline')
      ctx.work.start(running.id)
      await until(() => ctx.projects.task(running.id)?.dispatchState === 'working')
      ctx.work.start(queued.id)
      await vi.advanceTimersByTimeAsync(0)
      expectWaitLine(ctx, queued, 'Waiting for the agent to finish Write the runbook (running for under 1 min)')
      await vi.advanceTimersByTimeAsync(120_000)
      expectWaitLine(ctx, queued, 'Waiting for the agent to finish Write the runbook (running for 2 min)')
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('spaces starts by 30 seconds, then waits across projects until either slot frees and journals each wait once', async () => {
    const ctx = await core(undefined, undefined, {})
    vi.useFakeTimers()
    try {
      await ctx.plugin(Log, { dataDir })
      ctx.work.setBuilderLimit(2)
      const release = holdBuilders()
      const first = setup(ctx).task('First')
      const second = setup(ctx).task('Second')
      const third = setup(ctx).task('Third')
      ctx.work.start(first.id)
      await vi.advanceTimersByTimeAsync(0)
      ctx.work.start(second.id)
      await vi.advanceTimersByTimeAsync(0)
      expectWaitLine(ctx, second, 'Starts in about 30 seconds: builders start one at a time')
      await vi.advanceTimersByTimeAsync(29_999)
      expect(ctx.projects.task(second.id)?.dispatchState).toBe('queued')
      await vi.advanceTimersByTimeAsync(1)
      await until(() => ctx.projects.task(first.id)?.dispatchState === 'working' && ctx.projects.task(second.id)?.dispatchState === 'working')
      ctx.work.start(third.id)
      await vi.advanceTimersByTimeAsync(0)
      expectWaitLine(ctx, third, 'Waits for a free slot on this computer (2 of 2 slots in use) · First, Second')
      await vi.advanceTimersByTimeAsync(60_000)
      expectWaitLine(ctx, third, 'Waits for a free slot on this computer (2 of 2 slots in use) · First, Second')
      const waits = (await ctx.log.query({ eventPrefix: 'work.slot_wait' })).entries.filter(entry => entry.taskId === third.id)
      expect(waits).toEqual([expect.objectContaining({ data: { working: 2, limit: 2, loadPerCore: expect.any(Number) } })])
      await vi.waitFor(() => expect(release.get(second.agentId!)).toBeTypeOf('function'), { timeout: 5_000 })
      release.get(second.agentId!)!()
      await vi.waitFor(() => expect(ctx.projects.task(third.id)?.dispatchState).toBe('working'), { timeout: 5_000 })
      expect(ctx.projects.task(third.id)?.dispatchState).toBe('working')
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('lets reviews start during a builder wait and prefers a manual start, then priority and age', async () => {
    const ctx = await core(undefined, undefined, {})
    vi.useFakeTimers()
    try {
      ctx.work.setBuilderLimit(1)
      const release = holdBuilders()
      const first = setup(ctx).task('First')
      const low = setup(ctx).task('Low priority')
      const older = setup(ctx).task('Older high priority')
      await vi.advanceTimersByTimeAsync(1)
      const newer = setup(ctx).task('Newer high priority')
      const manual = setup(ctx).task('Manual')
      for (const task of [older, newer]) ctx.projects.updateTask(task.id, { priority: 'High' })
      ctx.work.start(first.id)
      await vi.advanceTimersByTimeAsync(0)
      for (const task of [low, newer, older, manual]) ctx.work.start(task.id, { kind: 'sparky' })
      ctx.work.start(manual.id, { kind: 'person' })

      const reviewed = setup(ctx).task('Ready for review')
      const started = ctx.nodes.self()
      ctx.projects.setReview(reviewed.projectId, 'reviewer')
      ctx.projects.record(reviewed.id, { status: 'Review', reviewAttempt: 'slot-review' })
      vi.spyOn(ctx.work, 'reviewAnswer').mockResolvedValue('Looks good.\nVERDICT: approve')
      ctx.projects.createReview({ id: 'slot-review', taskId: reviewed.id, projectId: reviewed.projectId, round: 1, agentId: low.agentId!, agentName: 'Scout', nodeId: started.id, nodeName: started.name, source: reviewSource(ctx.projects.task(reviewed.id)!), prompt: 'Review', state: 'queued', note: '', createdAt: Date.now() })
      await vi.advanceTimersByTimeAsync(2_000)
      expect(ctx.projects.reviewRecord(reviewed.projectId, 'slot-review')?.state).toBe('approved')
      await until(() => ctx.projects.task(first.id)?.dispatchState === 'working')
      expect(ctx.projects.task(low.id)?.dispatchState).toBe('queued')

      await vi.waitFor(() => expect(release.get(first.agentId!)).toBeTypeOf('function'), { timeout: 5_000 })
      release.get(first.agentId!)!()
      await vi.advanceTimersByTimeAsync(30_000)
      await vi.waitFor(() => expect(release.get(manual.agentId!)).toBeTypeOf('function'), { timeout: 5_000 })
      expect(ctx.projects.task(manual.id)?.dispatchState).toBe('working')
      release.get(manual.agentId!)!()
      await vi.advanceTimersByTimeAsync(30_000)
      await vi.waitFor(() => expect(ctx.projects.task(older.id)?.dispatchState).toBe('working'), { timeout: 5_000 })
      expect(ctx.projects.task(newer.id)?.dispatchState).toBe('queued')
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('drops stopped tasks and removed agents while waiting for a slot', async () => {
    const ctx = await core(undefined, undefined, {})
    vi.useFakeTimers()
    try {
      ctx.work.setBuilderLimit(1)
      const release = holdBuilders()
      const first = setup(ctx).task('First')
      const stopped = setup(ctx).task('Stop this')
      const removed = setup(ctx).task('Remove this agent')
      ctx.work.start(first.id)
      await vi.advanceTimersByTimeAsync(0)
      ctx.work.start(stopped.id)
      ctx.work.start(removed.id)
      await vi.advanceTimersByTimeAsync(0)
      ctx.work.stop(stopped.id)
      ctx.bots.remove(removed.agentId!)
      await vi.advanceTimersByTimeAsync(0)
      expect(ctx.work.states().map(run => run.taskId)).toEqual([first.id])
      for (const task of [stopped, removed]) expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held' })
      await vi.waitFor(() => expect(release.get(first.agentId!)).toBeTypeOf('function'), { timeout: 5_000 })
      release.get(first.agentId!)!()
      await vi.advanceTimersByTimeAsync(30_000)
      await vi.waitFor(() => expect(ctx.work.states()).toEqual([]), { timeout: 5_000 })
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('keeps the setting, queued starts and remaining spacing through a relaunch', async () => {
    let ctx = await core(undefined, undefined, {})
    vi.useFakeTimers()
    try {
      await ctx.plugin(Log, { dataDir })
      ctx.work.setBuilderLimit(2)
      holdBuilders()
      const first = setup(ctx).task('First')
      const queued = setup(ctx).task('Queued')
      const deferred = setup(ctx).task('Deferred')
      const firstStarted = Date.now()
      ctx.work.start(first.id)
      await until(() => ctx.projects.task(first.id)?.dispatchState === 'working')
      ctx.work.start(queued.id)
      await vi.advanceTimersByTimeAsync(10_000 - (Date.now() - firstStarted))
      ctx.nodes.updater = { updating: true, holdingStarts: true, applying: false, beforeWork: async () => true } as never
      ctx.work.start(deferred.id, { kind: 'person' })
      expect(ctx.projects.task(deferred.id)?.dispatchState).toBe('after_update')

      await ctx.fiber.dispose()
      ctx = await core(undefined, undefined, {})
      await ctx.plugin(Log, { dataDir })
      ctx.work.recover()
      expect(ctx.work.getBuilderLimit()).toBe(2)
      await vi.advanceTimersByTimeAsync(19_999)
      expect(ctx.projects.task(queued.id)?.dispatchState).toBe('queued')
      expect(ctx.projects.task(deferred.id)?.dispatchState).toBe('queued')
      await vi.advanceTimersByTimeAsync(1)
      await until(() => ctx.projects.task(deferred.id)?.dispatchState === 'working')
      expect(ctx.projects.task(queued.id)?.dispatchState).toBe('queued')
      await vi.advanceTimersByTimeAsync(30_000)
      await until(() => ctx.projects.task(queued.id)?.dispatchState === 'working')
      expect((await ctx.log.query({ eventPrefix: 'work.slot_wait' })).entries.filter(entry => entry.taskId === queued.id)).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })
})

it('keeps task knowledge Open when the selected provider is unresolved', async () => {
  expect(knowledgeRouteClass(undefined, 'm')).toBeUndefined()
  const status = { ...await fake.status(), id: 'free', routeClass: 'paid-api', providerRouteClasses: { paid: 'paid-api', public: 'free' } } as const
  expect(knowledgeRouteClass(status, 'retired/model')).toBeUndefined()
  expect(knowledgeRouteClass(status, 'paid')).toBeUndefined()
  expect(knowledgeRouteClass(status, '')).toBeUndefined()
  expect(knowledgeRouteClass(status, 'paid/model')).toBe('paid-api')
  expect(knowledgeRouteClass(status, 'public/model')).toBe('free')
})

it.each([
  ['local', true],
  ['free', true],
  ['free', false],
] as const)('filters builder knowledge on a %s route with privacy labels set: %s', async (routeClass, labelled) => {
  const ctx = await core(undefined, undefined, undefined, true)
  try {
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
    const orgId = ctx.orgs.active()
    const project = projectWithCheckout(ctx, dataDir, { orgId, name: 'Launch day' })
    const scope = `project:${project.id}`
    const builder = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'privacy-builder', model: 'provider/model', instructions: '' })
    ctx.effect(() => ctx.runtimes.add({
      ...fake, id: builder.runtime,
      status: async () => ({ ...await fake.status(), id: builder.runtime, routeClass: 'free', providerRouteClasses: { provider: routeClass } }),
    }))
    const rule = ctx.knowledge.write(scope, { title: 'Internal release rule', category: 'Rules', body: 'Ask the release owner before deploying.' })
    const matched = ctx.knowledge.write(scope, { title: 'Rollback cluster', body: 'Rollback restores the cluster snapshot.' })
    const fallback = ctx.knowledge.write('global', { title: 'Internal dashboard', body: 'The dashboard tracks the rehearsal.' })
    ctx.knowledge.write(scope, { title: 'Open checklist', body: 'Rollback checklists are published.' })
    if (labelled) {
      for (const { id } of [rule, matched, fallback]) ctx.knowledge.setPrivacy({ kind: 'note', id }, 'private')
    }
    const item = ctx.projects.createTask({ projectId: project.id, name: 'Rollback', agentId: builder.id })
    let prompt: string | undefined
    let original: string | undefined
    reply = async function* (request) {
      prompt = request.messages.at(-1)?.content
      original = workContext({
        project, task: ctx.projects.task(item.id)!, agent: builder, business: ctx.orgs.list().find(org => org.id === orgId)!.name,
        folder: request.workspace?.folder, knowledge: ctx.knowledge.relevant(item.name, project.id), rules: ctx.knowledge.rules(project.id),
      }).map(part => part.text).join('\n\n')
      yield 'Finished.'
    }
    ctx.work.start(item.id)
    await until(() => prompt !== undefined && ctx.work.states().length === 0)
    expect(prompt).toContain('Open checklist')
    const seesPrivate = !labelled
    for (const note of [rule, matched, fallback]) {
      const body = ctx.knowledge.read(note.scopeId, note.id).body.trim()
      if (seesPrivate) expect(prompt).toContain(body)
      else {
        expect(prompt).not.toContain(note.title)
        expect(prompt).not.toContain(body)
      }
    }
    if (!labelled) expect(prompt).toBe(original)
    const entries = (await ctx.log.query({ eventPrefix: 'knowledge.sent', agentId: builder.id })).entries
    expect(entries.map(entry => entry.data)).toEqual([{ sourceCount: seesPrivate ? 4 : 1 }])
  } finally { await ctx.fiber.dispose() }
})

it.each([true, false])('returns at most four readable search matches with FTS enabled: %s', async fts => {
  const ctx = await core()
  try {
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
    const { knowledge } = ctx
    if (!fts) Reflect.set(knowledge, 'fts', false)
    const scope = 'global'
    for (let i = 0; i < 5; i++) {
      const note = knowledge.write(scope, { title: `Internal procedure ${i}`, body: 'Quasar rollback snapshot.' })
      knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
    }
    for (let i = 0; i < 6; i++) knowledge.write(scope, { title: `Open procedure ${i}`, body: 'Quasar instructions are published.' })

    const query = 'quasar rollback snapshot'
    const unfiltered = knowledge.search(scope, query)
    expect(unfiltered).toHaveLength(4)
    expect(unfiltered.every(note => note.title.startsWith('Internal'))).toBe(true)
    expect(knowledge.search(scope, query, knowledge.privacyFilter('local'))).toEqual(unfiltered)
    const canRead = knowledge.privacyFilter('free')
    const filtered = knowledge.search(scope, query, canRead)
    expect(filtered).toHaveLength(4)
    expect(filtered.every(note => note.title.startsWith('Open'))).toBe(true)
    expect(knowledge.search(scope, query, note => canRead(note) && note.id === filtered[0]!.id)).toEqual(filtered.slice(0, 1))
  } finally { await ctx.fiber.dispose() }
})

it.each([
  ['builtin', 'local', true],
  ['free', 'free', true],
  ['claude-code', 'own-vendor', false],
  ['claude-code', 'own-vendor', true],
] as const)('filters rules at review dispatch for %s (%s, masking enabled: %s) and queues only Open rules for older reviewers', async (runtime, routeClass: RouteClass, enabled) => {
  const ctx = await core(undefined, undefined, undefined, true)
  const diff = 'diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new\n'
  const readDiff = vi.spyOn(gitOperations, 'gitWorkDiff').mockResolvedValue(diff)
  try {
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
    const { task } = setup(ctx)
    const item = task('Change the greeting')
    const protectedRoute = enabled && routeClass !== 'local'
    const oldResult = 'Updated the greeting for old-greeting@example.test.'
    ctx.projects.record(item.id, { result: oldResult })
    if (enabled) ctx.projects.update(item.projectId, { sanitizeKnowledge: true })
    await ctx.plugin(ProjectChat)
    const scope = `project:${item.projectId}`
    const privateBody = 'Use the preview greeting.'
    const openBody = 'Use a friendly greeting for ' + 'fixture-greeting@example.test.'
    const rule = ctx.knowledge.write(scope, { title: 'Internal greeting rule', category: 'Rules', body: privateBody })
    const open = ctx.knowledge.write(scope, { title: 'Open greeting rule', category: 'Rules', body: openBody })
    ctx.knowledge.setPrivacy({ kind: 'note', id: rule.id }, 'private')
    ctx.effect(() => ctx.runtimes.add({
      ...fake, id: runtime, status: async () => ({ ...await fake.status(), id: runtime, routeClass }),
    }))
    const reviewer = ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime, model: 'm', instructions: '' })
    vi.spyOn(ctx.work, 'approve').mockImplementation(async () => ctx.projects.task(item.id)!)
    let prompt: string | undefined
    reply = async function* (request) {
      if (request.reviewOnly) prompt = request.messages.at(-1)?.content
      yield 'Checked the changed line.\nVERDICT: approve'
    }
    ctx.projects.setReview(item.projectId, 'reviewer')
    ctx.projects.record(item.id, { status: 'Review', worktree: ctx.projects.project(item.projectId)!.folder! })
    await until(() => ctx.projects.task(item.id)?.reviewedBy === reviewer.name)
    const queued = ctx.projects.reviews(item.projectId)[0]!.prompt
    expect(queued).toContain(openBody)
    expect(queued).toContain(oldResult)
    expect(queued).toContain('"rulesPrivacy":"owner-open-v1"')
    expect(prompt).not.toContain('rulesPrivacy')
    expect(queued).not.toContain(rule.title)
    expect(queued).not.toContain(privateBody)
    expect(prompt).toContain(protectedRoute ? 'Use a friendly greeting for [EMAIL_1].' : openBody)
    if (protectedRoute) {
      expect(prompt).not.toContain(openBody)
      expect(prompt).not.toContain('"result":')
      expect(prompt).not.toContain('old-greeting@example.test')
    } else {
      expect(prompt).toContain(oldResult)
    }
    expect(ctx.projectChat.history(item.projectId).filter(message => message.content === 'Personal values masked: 1')).toHaveLength(protectedRoute ? 1 : 0)
    expect(prompt).not.toContain(rule.title)
    expect(prompt).not.toContain(privateBody)
    if (routeClass === 'local') {
      const messages = ctx.projectChat.history(item.projectId).map(message => message.content)
      expect(messages.filter(text => text.includes('Private note was left out'))).toEqual([
        `${item.code} ${item.name}: 1 Private note was left out: this turn uses a project folder.`,
      ])
    }
    const entries = (await ctx.log.query({ eventPrefix: 'knowledge.sent', agentId: reviewer.id })).entries
    expect(entries.map(entry => entry.data)).toEqual([{ sourceCount: 1 }])
    if (protectedRoute) {
      const cut = reviewPrompt({ ...item, result: oldResult }, diff.repeat(1000))
      const readRules = vi.spyOn(ctx.knowledge, 'rules')
      prompt = undefined
      await expect(ctx.work.reviewAnswer(reviewer.id, cut, undefined, undefined, false, undefined, undefined, undefined, undefined,
        { projectId: item.projectId, taskId: item.id })).rejects.toThrow('diff too large')
      expect(readRules).not.toHaveBeenCalled()
      expect(prompt).toBeUndefined()
    }
  } finally {
    await ctx.fiber.dispose()
    readDiff.mockRestore()
  }
})

it.each([
  ['private', false],
  ['trusted', false],
  ['open', false],
  ['open', true],
] as const)('handles a malformed reviewer answer from a %s rule when the route changes (masking enabled: %s)', async (label, enabled) => {
  const ctx = await core()
  const diff = 'diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new\n'
  const readDiff = vi.spyOn(gitOperations, 'gitWorkDiff').mockResolvedValue(diff)
  try {
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
    const item = setup(ctx).task('Change the greeting')
    if (enabled) ctx.projects.update(item.projectId, { sanitizeKnowledge: true })
    const scope = `project:${item.projectId}`
    const rule = ctx.knowledge.write(scope, { title: 'Greeting rule', category: 'Rules', body: 'Use the preview greeting for malformed-greeting@example.test.' })
    if (label !== 'open') ctx.knowledge.setPrivacy({ kind: 'note', id: rule.id }, label)
    const malformed = label === 'private' ? 'I checked the preview greeting.'
      : 'I checked the preview greeting for ' + (enabled ? '[EMAIL_1]' : 'malformed-greeting@example.test') + '.'
    let cloudReady = false
    let localPrompt: string | undefined
    let firstReviewId: string | undefined
    const cloudPrompts: string[] = []
    ctx.effect(() => ctx.runtimes.add({
      ...fake, id: 'builtin', status: async () => ({ ...await fake.status(), id: 'builtin', routeClass: enabled ? 'own-vendor' : 'local' }),
      async *chat(request) {
        localPrompt = request.messages.at(-1)?.content
        firstReviewId = ctx.projects.reviews(item.projectId).find(review => review.state === 'reviewing')?.id
        cloudReady = true
        yield { type: 'text', delta: malformed }
      },
    }))
    ctx.effect(() => ctx.runtimes.add({
      ...fake, id: 'ollama', status: async () => ({ ...await fake.status(), id: 'ollama', state: cloudReady ? 'ready' : 'needs-setup' }),
      async *chat(request) {
        cloudPrompts.push(request.messages.at(-1)?.content ?? '')
        yield { type: 'text', delta: 'Checked the changed line.\nVERDICT: approve' }
      },
    }))
    ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: 'ollama', model: 'example:cloud', instructions: '' })
    vi.spyOn(ctx.work, 'approve').mockImplementation(async () => ctx.projects.task(item.id)!)
    ctx.projects.setReview(item.projectId, 'reviewer')
    ctx.projects.record(item.id, { status: 'Review', result: 'Updated the greeting.', worktree: ctx.projects.project(item.projectId)!.folder! })
    await until(() => firstReviewId !== undefined && ctx.projects.reviewRecord(item.projectId, firstReviewId)?.finishedAt !== undefined)
    if (label === 'private') {
      expect(localPrompt).not.toContain('malformed-greeting@example.test')
      expect(cloudPrompts.join('\n')).not.toContain('malformed-greeting@example.test')
    } else {
      expect(localPrompt).toContain('Use the preview greeting for ' + (enabled ? '[EMAIL_1].' : 'malformed-greeting@example.test.'))
    }
    const first = ctx.projects.reviewRecord(item.projectId, firstReviewId!)
    if (label !== 'trusted' && !enabled) {
      expect(first?.state).toBe('approved')
      expect(cloudPrompts).toEqual([expect.stringContaining(malformed)])
    } else {
      expect(first).toMatchObject({ state: 'failed', note: 'Reviewer returned an invalid verdict.' })
      expect(cloudPrompts.some(prompt => prompt.includes(malformed))).toBe(false)
    }
  } finally {
    await ctx.fiber.dispose()
    readDiff.mockRestore()
  }
})

it.each([
  ['builtin', 'local', 'legacy'],
  ['free', 'free', 'legacy'],
  ['builtin', 'local', 'owner-approved'],
  ['free', 'free', 'owner-approved'],
  ['builtin', 'local', 'modified'],
] as const)('filters remote rules on a %s %s reviewer with %s evidence', async (runtime, routeClass, evidence) => {
  const owner = await core()
  const reviewerDir = join(temp, 'reviewer')
  mkdirSync(reviewerDir)
  const reviewer = await core(undefined, undefined, undefined, true, reviewerDir)
  try {
    await reviewer.plugin(Knowledge, { dir: join(reviewerDir, 'knowledge') })
    const item = setup(owner).task('Review the greeting')
    const { projectId } = item
    const scope = `project:${projectId}`
    const rule = { title: 'Owner-only rule', category: 'Rules', body: 'Use the preview greeting.' }
    owner.projects.setReview(projectId, 'reviewer')
    reviewer.projects.adopt(owner.projects.project(projectId)!)
    // A copy of the rule on the reviewer computer cannot establish the owner's label.
    reviewer.knowledge.write(scope, rule)
    reviewer.effect(() => reviewer.runtimes.add({
      ...fake, id: runtime, status: async () => ({ ...await fake.status(), id: runtime, routeClass }),
    }))
    const agent = reviewer.bots.create({ name: 'Reviewer', role: 'reviewer', runtime, model: 'm', instructions: '' })
    const node = reviewer.nodes.self()
    const id = 'remote-review'
    const task = owner.projects.record(item.id, { status: 'Review', result: 'Updated the greeting.', reviewAttempt: id })
    const diff = 'diff --git a/greeting.txt b/greeting.txt\n--- a/greeting.txt\n+++ b/greeting.txt\n@@ -1 +1 @@\n-old\n+new\n'
    const queued = reviewPrompt({
      ...task, rules: `Project rules\n### Rules · ${rule.title}\n${rule.body}`,
      ...(evidence === 'legacy' ? {} : { rulesPrivacy: 'owner-open-v1' }),
    }, diff)
    expect(queued).toContain(rule.body)
    owner.projects.createReview({
      id, taskId: item.id, projectId, round: 1, agentId: agent.id, agentName: agent.name, nodeId: node.id, nodeName: node.name,
      source: reviewSource(task), prompt: queued, state: 'queued', note: '', createdAt: Date.now(),
    })
    let prompt: string | undefined
    reply = async function* (request) {
      if (request.reviewOnly) prompt = request.messages.at(-1)?.content
      yield 'Checked the changed line.\nVERDICT: approve'
    }
    if (evidence === 'modified') {
      const reviewAnswer = reviewer.work.reviewAnswer.bind(reviewer.work)
      vi.spyOn(reviewer.work, 'reviewAnswer').mockImplementation((agentId, text, ...args) =>
        reviewAnswer(agentId, text.replace(rule.body, 'Use a different greeting.'), ...args))
    }
    reviewer.oplog.apply(scope, owner.oplog.since(scope, {}))
    await until(() => reviewer.projects.reviewRecord(projectId, id)?.finishedAt !== undefined)
    expect(reviewer.projects.reviewRecord(projectId, id)).toMatchObject({ state: 'approved' })
    expect(prompt).toContain('Updated the greeting.')
    expect(prompt).toContain(JSON.stringify(diff))
    expect(prompt).not.toContain('rulesPrivacy')
    expect(prompt).not.toContain('Use a different greeting.')
    if (evidence === 'owner-approved') {
      expect(prompt).toContain(rule.title)
      expect(prompt).toContain(rule.body)
    } else {
      expect(prompt).not.toContain(rule.title)
      expect(prompt).not.toContain(rule.body)
    }
    const entries = (await reviewer.log.query({ eventPrefix: 'knowledge.sent', agentId: agent.id })).entries
    expect(entries.map(entry => entry.data)).toEqual([{ sourceCount: evidence === 'owner-approved' ? 1 : 0 }])
  } finally {
    await reviewer.fiber.dispose()
    await owner.fiber.dispose()
  }
})

it('starts a separate task session when knowledge permissions change', async () => {
  const ctx = await core()
  try {
    const turns: EngineTurn[] = []
    ctx.provide('engine')
    ctx.set('engine', {
      serves: () => true,
      async turn(turn: EngineTurn) {
        turns.push(turn)
        turn.onText(turns.length === 5 ? 'Finished using old-contact@example.test.' : 'Finished.')
        return { outcome: { kind: 'completed' }, tools: [] }
      },
    })
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Launch day' })
    const builder = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'privacy-builder', model: 'free/model', instructions: '' })
    ctx.effect(() => ctx.runtimes.add({
      ...fake, id: builder.runtime,
      status: async () => ({ ...await fake.status(), id: builder.runtime, providerRouteClasses: { free: 'free', local: 'local', trusted: 'own-vendor' } }),
    }))
    const body = 'Rollback restores the rehearsal snapshot.'
    const note = ctx.knowledge.write(`project:${project.id}`, { title: 'Rollback guide', body })
    const item = ctx.projects.createTask({ projectId: project.id, name: 'Rollback', agentId: builder.id })
    const finished = (count: number) => until(() => turns.length === count && ctx.projects.task(item.id)?.status === 'Review' && ctx.work.states().length === 0)

    ctx.work.start(item.id)
    await finished(1)
    ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
    ctx.work.sendBack(item.id, 'Check the rollout again.')
    await finished(2)
    ctx.bots.update(builder.id, { model: 'local/model' })
    ctx.work.sendBack(item.id, 'Verify the changed rollout.')
    await finished(3)
    ctx.work.sendBack(item.id, 'Recheck the changed rollout.')
    await finished(4)
    ctx.bots.update(builder.id, { model: 'free/model' })
    ctx.work.sendBack(item.id, 'Check the final rollout.')
    await finished(5)
    ctx.projects.update(project.id, { sanitizeKnowledge: true })
    ctx.bots.update(builder.id, { model: 'trusted/model' })
    ctx.work.sendBack(item.id, 'Check after changing the privacy setting.')
    await finished(6)

    const [unlabelled, free, local, retry, freeAgain, protectedTurn] = turns
    expect(unlabelled?.chatId).toBe(`task-${item.id}`)
    expect(unlabelled?.text).toContain(body)
    expect(free?.chatId).not.toBe(unlabelled?.chatId)
    expect(free?.text).not.toContain(body)
    expect(local?.chatId).not.toBe(free?.chatId)
    expect(local?.text).not.toContain(body)
    expect(retry?.chatId).toBe(local?.chatId)
    expect(freeAgain?.chatId).toBe(free?.chatId)
    expect(freeAgain?.text).not.toContain(body)
    expect(protectedTurn?.knowledgePolicy).toMatch(/^sanitized:/)
    expect(protectedTurn?.text).not.toContain('old-contact@example.test')
    expect(protectedTurn?.text).toContain('Check after changing the privacy setting.')
  } finally { await ctx.fiber.dispose() }
})

it('gives a builder the largest reachable reviewer budget', async () => {
  const ctx = await core()
  try {
    const { task } = setup(ctx)
    const item = task('Fix the release')
    ctx.projects.setReview(item.projectId, 'reviewer')
    for (const [id, window] of [['free', 40_000], ['ollama', 65_536]] as const) {
      ctx.effect(() => ctx.runtimes.add({
        ...fake, id, contextWindow: () => window,
        status: async () => ({ ...await fake.status(), id }),
      }))
      ctx.bots.create({ name: id, role: 'reviewer', runtime: id, model: 'm', instructions: '' })
    }
    let prompt: string | undefined
    reply = async function* (request) {
      if (!request.reviewOnly) prompt = request.messages.at(-1)?.content
      yield 'Finished'
    }
    ctx.work.start(item.id)
    await until(() => prompt?.includes('The largest reviewer reads 65,536 characters.') === true)
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each([200_000, 32_768])('reroutes a small diff after the full Ollama prompt overflows, with a %i-token alternate', async alternateWindow => {
  const ctx = await core()
  const model = 'kimi-k3.1-pro:cloud'
  const fetchOllama = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.pathname === '/api/tags') return Response.json({ models: [{ name: model }] })
    if (url.pathname === '/api/show') return Response.json({ model_info: { 'kimi.context_length': 262_144 } })
    throw new Error('Unexpected request: ' + url)
  })
  const diff = 'diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new\n'
  const readDiff = vi.spyOn(gitOperations, 'gitWorkDiff').mockResolvedValue(diff)
  try {
    await ctx.plugin(ollama, { baseUrl: 'http://ollama.test' })
    const small = ctx.bots.create({ name: 'Kimi reviewer', role: 'reviewer', runtime: 'ollama', model, instructions: '' })
    const smallChat = vi.spyOn(ctx.runtimes.get('ollama')!, 'chat')
    ctx.effect(() => ctx.runtimes.add({
      ...fake, id: 'claude-code', contextWindow: () => alternateWindow,
      status: async () => ({ ...await fake.status(), id: 'claude-code' }),
    }))
    const alternate = ctx.bots.create({ name: 'Claude reviewer', role: 'reviewer', runtime: 'claude-code', model: 'm', instructions: '' })
    const { task } = setup(ctx)
    const item = task('Change one line', '界'.repeat(7000))
    const history = '界'.repeat(4500)
    const worktree = ctx.projects.project(item.projectId)!.folder!
    const approve = vi.spyOn(ctx.work, 'approve').mockImplementation(async () => ctx.projects.task(item.id)!)
    const requests: RuntimeChatRequest[] = []
    reply = async function* (request) {
      requests.push(request)
      yield 'Checked the changed line.\nVERDICT: approve'
    }
    ctx.projects.setReview(item.projectId, 'reviewer')
    ctx.projects.record(item.id, { status: 'Review', result: 'Updated one line.', worktree,
      notes: [{ id: 'earlier-note', text: history, author: 'person:window', at: Date.now(), state: 'recorded' }] })

    const current = () => ctx.projects.task(item.id)!
    const reviews = () => ctx.projects.reviews(item.projectId)
    if (alternateWindow > 32_768) {
      await until(() => current().reviewedBy === alternate.name)
      expect(reviews().map(({ agentId, state }) => ({ agentId, state }))).toEqual([
        { agentId: small.id, state: 'failed' },
        { agentId: alternate.id, state: 'approved' },
      ])
      expect(requests).toHaveLength(1)
      expect(requests[0]?.messages[0]?.content).toContain(history)
      expect(requests[0]?.messages[0]?.content).toContain(JSON.stringify(diff).slice(1, -1))
      expect(current().reviewNotice).toBeUndefined()
      expect(current().reviewRetry?.attempts).toBe(1)
    } else {
      await until(() => current().reviewNotice?.includes('the complete review prompt is too large for every eligible reviewer') === true)
      await ctx.work.reviewTasks()
      expect(reviews()).toHaveLength(1)
      expect(requests).toEqual([])
      expect(approve).not.toHaveBeenCalled()
      expect(needsYou(ctx.projects.project(item.projectId)!, [current()])).toMatchObject([{
        taskId: item.id, reason: 'the complete review prompt is too large for every eligible reviewer',
      }])
    }
    expect(reviews()[0]).toMatchObject({
      agentId: small.id, state: 'failed', changedLines: 2,
      note: expect.stringContaining(`${model}'s 32768-token context window`),
    })
    expect(smallChat).toHaveBeenCalledOnce()
    expect(fetchOllama.mock.calls.some(([input]) => String(input).endsWith('/api/chat'))).toBe(false)
  } finally {
    await ctx.fiber.dispose()
    readDiff.mockRestore()
    fetchOllama.mockRestore()
  }
})

it('tells reviewers that untouched tests passing alone are no reason to send work back', () => {
  const task: Task = {
    id: 'task', projectId: 'project', name: 'Update the greeting', prompt: 'Change the greeting.',
    status: 'Review', priority: 'Medium', createdAt: 1, updatedAt: 2,
    proof: [
      { status: 'failed', label: 'Tests', command: 'npm test', at: 2, ownFailedFiles: [], untouchedFailedFiles: ['tests/quiet.test.ts'] },
      { status: 'passed', label: 'Tests passed alone', command: 'npm test', at: 2, note: 'tests/quiet.test.ts' },
    ],
  }

  const prompt = reviewPrompt(task, '-old greeting\n+new greeting\n')

  expect(prompt).toContain('If a failed Tests line is followed by a "Tests passed alone" line listing only files the task did not change, do not send the task back for that failure alone.')
})

it('trims optional review evidence for Claude when desk guidance uses the remaining context budget', async () => {
  const ctx = await core()
  try {
    const window = 12_000
    ctx.effect(() => ctx.runtimes.add({
      ...fake, id: 'claude-code', contextWindow: () => window,
      status: async () => ({ ...await fake.status(), id: 'claude-code' }),
    }))
    const reviewer = ctx.bots.create({ name: 'Claude reviewer', role: 'reviewer', runtime: 'claude-code', model: 'm', instructions: '' })
    const { task } = setup(ctx, false)
    const item = task('Change one line', 'Update the greeting.')
    const skill = join(dataDir, 'review-skill.md')
    const guidance = 'Review the project conventions. '.repeat(500)
    writeFileSync(skill, guidance)
    await ctx.plugin(Desks)
    vi.spyOn(ctx.desks, 'seatTools').mockImplementation(async (_project, _seat, _agent, _runtime, _workspace, signal) => {
      const tools = new SeatToolScope(signal)
      tools.skills.push(skill)
      return tools
    })
    const diff = '-old\n+new\n'
    const result = 'Builder evidence. '.repeat(400)
    const prompt = reviewPrompt({ ...item, result }, diff, window, 'claude-code')
    const requests: RuntimeChatRequest[] = []
    reply = async function* (request) {
      requests.push(request)
      yield 'Checked the changed line.\nVERDICT: approve'
    }

    await expect(ctx.work.reviewAnswer(reviewer.id, prompt, undefined, undefined, false, diff, undefined, undefined, undefined,
      { projectId: item.projectId, taskId: item.id })).resolves.toContain('VERDICT: approve')
    expect(requests).toHaveLength(1)
    const { bot, messages } = requests[0]!
    const delivered = messages[0]!.content
    expect(bot.instructions).toContain(guidance)
    expect(prompt).toContain(result)
    expect(delivered).not.toContain(result)
    expect(delivered).toContain(item.prompt)
    expect(delivered).toContain(JSON.stringify(diff).slice(1, -1))
    expect(contextSize(bot.instructions + '\n\n' + delivered)).toBeLessThanOrEqual(window / 2)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('asks for focused builder tests when the app runs Tests', async () => {
  const ctx = await core()
  try {
    const { scout, task } = setup(ctx)
    const item = task('Fix the release')
    const input = {
      project: ctx.projects.project(item.projectId)!,
      business: 'Test',
      task: { ...item, acceptance: 'Release checks pass.', feedback: 'Fix tests/release.test.ts.', feedbackBy: 'sparky' as const },
      agent: ctx.bots.list().find(bot => bot.id === scout)!,
      knowledge: 'Release procedure',
    }
    const folder = { ...input, folder: dataDir }
    const original = workContext(folder)
    const size = (parts: ReturnType<typeof workContext>) => parts.find(part => part.name === 'Change size limits')
    expect(size(original)).toMatchObject({ required: true, text: expect.stringContaining(
      'This project merges a change by itself only up to 600 changed lines (lines added plus removed, tests included) and 60,000 characters of diff.',
    ) })
    const configured = workContext({ ...folder, project: { ...folder.project, mergeMaxDiff: 9_000, mergeMaxLines: 222 }, reviewBudget: 8_000 })
    expect(size(configured)?.text).toContain('This project merges a change by itself only up to 222 changed lines (lines added plus removed, tests included) and 9,000 characters of diff. The largest reviewer reads 8,000 characters.')
    expect(size(configured)?.text).toContain('Before you change any file')
    for (const task of [{ ...folder.task, sizeRepair: 'retried' as const }, { ...folder.task, splitFrom: { id: 'parent', name: 'Whole', prompt: 'Whole task' } }]) {
      const text = size(workContext({ ...folder, task, canSplit: false }))!.text
      expect(text).toContain('Plan the change to stay inside these limits.')
      expect(text).toContain('If the finished change still comes out larger, hand it in as it is')
      expect(text).not.toContain('Before you change any file')
      expect(text).not.toContain('If you find that out while working')
      expect(text).not.toContain('To propose a split')
    }
    const unlimited = workContext({ ...folder, project: { ...folder.project, mergeMaxLines: 0 } })
    expect(size(unlimited)).toBeUndefined()
    for (const parts of [configured, unlimited]) {
      expect(parts.find(part => part.name === 'Task scope')).toMatchObject({
        required: true,
        text: expect.stringContaining('Keep the change to what the task asks for.'),
      })
      expect(parts.find(part => part.name === 'Task scope')?.text).toContain(
        'If the change grows beyond what the task asks for, stop and report what is missing in your result.',
      )
    }
    expect(size(configured)?.text).toContain('If you find that out while working')
    expect(size(configured)?.text).toContain('Never leave out tests or required work to fit')

    const focused = workContext({ ...folder, checkLabels: ['Typecheck', 'Tests'] })
    const instructions = focused.at(-1)!.text
    expect(instructions).toContain('run the typecheck and only the test files for what you changed (tests for the files you edited and for the files that use them)')
    expect(instructions).toContain('Do not run the whole test suite or the production build, and do not leave a test, build or watcher running when you reply.')
    expect(instructions).toContain('You may still run the build when your change touches the build setup (package.json scripts, the bundler config or a tsconfig file).')
    expect(instructions).toContain('After you finish, the app runs Typecheck and Tests on this folder, attaches their output as the proof and sends you any failure')
    expect(instructions).not.toContain('build and run the tests')
    expect(focused.slice(0, -1)).toEqual(original.slice(0, -1))
    expect(focused.map(part => part.text)).toEqual(expect.arrayContaining([
      'Done when: Release checks pass.',
      'Sparky, who coordinates the project, sent your last attempt back with this note: Fix tests/release.test.ts.',
      'Release procedure',
    ]))
    expect(original.at(-1)!.text).toContain('build and run the tests the project has to check your work')
    expect(workContext({ ...folder, checkLabels: [] })).toEqual(original)
    expect(workContext({ ...folder, checkLabels: ['Typecheck'] })).toEqual(original)
    expect(workContext({ ...input, checkLabels: ['Tests'] })).toEqual(workContext(input))
    expect(workContext({ ...folder, checkLabels: ['Lint', 'Tests'] }).at(-1)!.text).toContain('the app runs Lint and Tests on this folder')
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each([{ files: undefined }, { files: [] as string[] }])('treats a Files line as guidance without a board file scope (%j)', async ({ files }) => {
  const ctx = await core()
  try {
    const { scout, task } = setup(ctx)
    const item = task('Fix the release')
    const parts = workContext({
      project: ctx.projects.project(item.projectId)!,
      business: 'Test',
      task: { ...item, prompt: 'Fix the release checks.\nFiles: src/release.ts', files },
      agent: ctx.bots.list().find(bot => bot.id === scout)!,
    })
    expect(parts.find(part => part.name === 'Task scope')?.text).toContain('Treat any "Files:" line in the task description as guidance and proceed with the smallest set of files and tests needed to complete the task.')
    expect(parts.some(part => part.name === 'Allowed files')).toBe(false)
    expect(parts.some(part => part.text.includes('Files: src/release.ts'))).toBe(true)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('uses free builder slots until the scheduled update and resumes held starts in request order', async () => {
  const updaterRoot = join(dataDir, 'runtime')
  mkdirSync(join(updaterRoot, 'out'), { recursive: true })
  let ctx = await core(undefined, undefined, undefined, true)
  let release!: () => void
  const working = new Promise<void>(resolve => { release = resolve })
  reply = async function* () { await working; yield 'Done' }
  const clock = vi.spyOn(Date, 'now')
  let cleanup: string | undefined
  try {
    const long = setup(ctx).task('Long build')
    const { task } = setup(ctx)
    const duringWait = task('Starts while the update waits')
    const first = task('First held start')
    const second = task('Second held start')
    const late = task('Held during installation')
    ctx.work.start(long.id)
    await until(() => ctx.projects.task(long.id)?.dispatchState === 'working')
    await until(() => ctx.projects.task(long.id)?.worktree !== undefined)
    let target = 'first-target'
    let built = ''
    const log = vi.fn()
    const relaunch = vi.fn((report: Parameters<typeof ctx.work.saveUpdateRelaunch>[0]) => ctx.work.saveUpdateRelaunch(report))
    const updater = new AutoUpdate({
      verifyRelease: async () => undefined,
      port: 0, recoveryLog: join(updaterRoot, 'recovery.log'), root: updaterRoot, version: 'old', enabled: true,
      batchMinutes: 12, updateWhenIdle: true,
      busy: () => ctx.work.computerBusy(true),
      changed: () => ctx.nodes.publishVersion(),
      relaunch, log, verifiedTree: commit => commit,
      run: async (cwd, command, args) => {
        if (command === 'npm') mkdirSync(join(cwd, 'out'))
        if (args[0] === 'branch') return 'main'
        if (args[0] === 'ls-remote') return `ref: refs/heads/main\tHEAD\n${target}\tHEAD`
        if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? (cwd === updaterRoot ? 'old' : built) : args[1]?.endsWith('^{tree}') ? args[1].slice(0, -7) : target
        if (args[0] === 'pull') built = args[3]!
        if (args[0] === 'worktree' && args[1] === 'add') {
          mkdirSync(args[3]!)
          cleanup = join(args[3]!, '..')
        }
        return ''
      },
    })
    ctx.nodes.updater = updater
    const now = Date.now()
    clock.mockReturnValue(now)
    await updater.check(true)
    clock.mockReturnValue(now + 10 * 60_000)
    target = 'batched-target'
    expect(await updater.beforeWork()).toBe(false)
    expect(updater.updating).toBe(false)
    ctx.work.start(duringWait.id)
    await until(() => ctx.projects.task(duringWait.id)?.dispatchState === 'working')
    expect(ctx.work.builderStatus().running).toBe(2)
    await until(() => ctx.projects.task(duringWait.id)?.worktree !== undefined)

    clock.mockReturnValue(now + 12 * 60_000)
    await updater.check(true)
    expect(await updater.beforeWork()).toBe(true)
    ctx.work.start(first.id)
    ctx.work.start(second.id, { kind: 'person' })
    expect([first, second].map(item => ctx.projects.task(item.id)?.dispatchState)).toEqual(['after_update', 'after_update'])
    expect(relaunch).not.toHaveBeenCalled()

    const drainingTarget = target
    target = 'newer-target'
    await updater.check(true, true)
    release()
    await until(() => !ctx.work.computerBusy(true))
    await updater.workFinished()
    expect(relaunch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: drainingTarget, heldStarts: 2 }))
    expect(log.mock.calls.filter(([event]) => event === 'update.starts_allowed')).toHaveLength(1)
    ctx.work.start(late.id)
    expect(ctx.projects.task(late.id)?.dispatchState).toBe('after_update')

    await ctx.fiber.dispose()
    ctx = await core(undefined, undefined, undefined, true)
    ctx.work.recover()
    await until(() => [first, second, late].every(item => ctx.projects.task(item.id)?.status === 'Review'))
    const starts = (await ctx.log.query({ eventPrefix: 'task.started' })).entries.reverse()
    expect(starts.filter(entry => [first.id, second.id, late.id].includes(entry.taskId!)).map(entry => entry.taskId)).toEqual([first.id, second.id, late.id])
    expect((await ctx.log.query({ eventPrefix: 'update.relaunched' })).entries).toEqual([
      expect.objectContaining({ data: { target: drainingTarget, waitedMs: expect.any(Number), heldStarts: 3, heldReviews: 0, beganStarts: 3 } }),
    ])
  } finally {
    release()
    await ctx.fiber.dispose()
    if (cleanup) rmSync(cleanup, { recursive: true, force: true })
    clock.mockRestore()
  }
})

it.each(['restart', 'failed update'] as const)('starts work saved during the update wait after a %s', async outcome => {
  let ctx = await core()
  try {
    await ctx.plugin(Log, { dataDir })
    const item = setup(ctx).task('After the update')
    const updater = { updating: true, holdingStarts: true, applying: false, beforeWork: async () => true }
    ctx.nodes.updater = updater as never
    await ctx.work.assignAndStart(item.id, { kind: 'person' })
    expect(ctx.projects.task(item.id)).toMatchObject({ status: 'In progress', dispatchState: 'after_update', startedBy: 'person:window' })
    expect(JSON.parse(readFileSync(join(dataDir, 'work.json'), 'utf8')).tasks).toContain(item.id)
    expect(ctx.work.computerBusy()).toBe(false)
    expect((await ctx.log.query({ eventPrefix: 'task.start_deferred' })).entries.reverse()).toEqual([expect.objectContaining({ taskId: item.id })])
    updater.applying = true
    ctx.work.start(item.id)
    expect(ctx.projects.task(item.id)?.dispatchState).toBe('after_update')
    expect((await ctx.log.query({ eventPrefix: 'task.start_deferred' })).entries).toHaveLength(1)
    if (outcome === 'restart') {
      await ctx.fiber.dispose()
      ctx = await core()
      expect(ctx.work.recover()).toBe(0)
    } else {
      updater.applying = updater.updating = updater.holdingStarts = false
      updater.beforeWork = async () => false
      ctx.nodes.publishVersion()
    }
    await until(() => ctx.projects.task(item.id)?.status === 'Review')
    expect(ctx.projects.task(item.id)?.startedBy).toBe('person:window')
    expect(JSON.parse(readFileSync(join(dataDir, 'work.json'), 'utf8')).tasks).not.toContain(item.id)
  } finally { await ctx.fiber.dispose() }
})

it.each(['answer', 'error'])('handles a pending agent %s after the runtime is disposed', async outcome => {
  const ctx = await core()
  let release!: () => void
  let started!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const asking = new Promise<void>(resolve => { started = resolve })
  reply = async function* () {
    started()
    await pending
    if (outcome === 'error') throw new Error('Runtime stopped')
    yield 'Finished'
  }
  try {
    const item = setup(ctx).task('Finish after shutdown')
    ctx.work.start(item.id)
    await asking
    await ctx.fiber.dispose()
    release()
    // Flush the reply and completion callbacks after their services are gone.
    await new Promise(resolve => setTimeout(resolve, 50))
  } finally {
    release()
    await ctx.fiber.dispose()
  }
})

it.each(['with SHA', 'without SHA', 'refused', 'lost', 'train lost', 'automatic train lost'] as const)('records and recovers the exact merge submission (response %s)', async response => {
  const automatic = response === 'automatic train lost'
  const train = automatic || response === 'train lost'
  const actor = automatic ? 'sparky' : 'person:window'
  const approvalAt = 1
  const lost = train || response === 'lost'
  const repo = testCheckout(dataDir)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const origin = join(temp, 'origin.git')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.com')
  writeFileSync(join(repo, 'perkos.json'), JSON.stringify({ checks: ['node -e "process.exit(0)"'] }))
  git('add', 'perkos.json')
  git('commit', '-qm', 'Configure merge checks')
  const base = git('rev-parse', 'HEAD')
  git('clone', '-q', '--bare', '.', origin)
  git('remote', 'set-url', 'origin', origin)
  git('switch', '-qc', 'feature')
  writeFileSync(join(repo, 'feature.txt'), 'Checked change\n')
  git('add', 'feature.txt')
  git('commit', '-qm', 'Feature')
  const head = git('rev-parse', 'HEAD')
  git('push', 'origin', 'feature')
  git('switch', '-q', 'main')
  let followerHead: string | undefined
  if (train) {
    git('switch', '-qc', 'follower')
    writeFileSync(join(repo, 'follower.txt'), 'Following update\n')
    git('add', 'follower.txt')
    git('commit', '-qm', 'Follower')
    followerHead = git('rev-parse', 'HEAD')
    git('push', 'origin', 'follower')
    git('switch', '-q', 'main')
  }

  let landed: string | undefined
  let latest = base
  let observedHead = head
  let observedBase = 'main'
  let writes = 0
  let guardedWrites = 0
  let reported = !lost
  let closedWithoutMerge = false
  let observedTip: string | undefined
  let tree: string | undefined
  const repository = { full_name: 'test/runtime' }
  const pr = 'https://github.com/test/runtime/pull/1'
  const advanceMain = (commit: string) => {
    landed = commit
    git('push', 'origin', `${commit}:refs/heads/main`)
    tree = git('rev-parse', commit + '^{tree}')
    latest = git('commit-tree', tree, '-p', commit, '-m', 'Later commit with the same tree')
    git('push', 'origin', `${latest}:refs/heads/main`)
  }
  const github = async (args: string[]) => {
    const route = args.find(arg => arg.startsWith('repos/'))!
    if (args.includes('PUT')) {
      writes += 1
      expect(args).toContain('sha=' + head)
      if (train) throw new Error('Unexpected individual submission')
      if (response === 'refused') return JSON.stringify({ merged: false, message: 'Not permitted' })
      const mergedTree = git('merge-tree', '--write-tree', base, head)
      advanceMain(git('commit-tree', mergedTree, '-p', base, '-p', head, '-m', 'Merge pull request'))
      if (lost) throw new Error('The connection ended before the response')
      return JSON.stringify({ merged: true, ...(response === 'with SHA' && { sha: landed }) })
    }
    if (route.endsWith('/git/ref/heads/main')) return JSON.stringify({ object: { sha: observedTip ?? latest } })
    if (route.endsWith('/pulls/1')) return JSON.stringify({ number: 1, state: (landed && reported) || closedWithoutMerge ? 'closed' : 'open', merged: landed !== undefined && reported,
      mergeable: true, mergeable_state: 'clean', base: { ref: observedBase, sha: base, repo: repository }, head: { ref: 'feature', sha: observedHead, repo: repository } })
    if (train && route.endsWith('/pulls/2')) return JSON.stringify({ number: 2, state: 'open', merged: false,
      mergeable: true, mergeable_state: 'clean', base: { ref: 'main', sha: base, repo: repository }, head: { ref: 'follower', sha: followerHead, repo: repository } })
    if (train && route.includes('/compare/')) {
      const [commit, tip] = route.split('/compare/')[1]!.split('...') as [string, string]
      const ancestor = git('merge-base', commit, tip)
      return JSON.stringify({ status: ancestor === commit ? 'ahead' : 'behind', merge_base_commit: { sha: ancestor } })
    }
    if (route.includes('/commits/')) return '{}'
    return JSON.stringify({ default_branch: 'main' })
  }
  const dependencies: PullRequests = {
    open: async () => { throw new Error('Unexpected pull request creation') },
    find: async () => undefined,
    view: async (_folder, url) => url === pr ? {
      state: landed && reported ? 'MERGED' : closedWithoutMerge ? 'CLOSED' : 'OPEN', headRefOid: observedHead, baseRefName: observedBase,
      number: 1, url: pr, title: 'Checked update',
    } : { state: 'OPEN', headRefOid: followerHead, baseRefName: 'main', number: 2, url, title: 'Following update' },
  }
  let taskId: string
  let held = false
  const options: Parameters<typeof core>[2] = train ? {
    mergeTurnStore: () => ({
      take: async expiresAt => { held = true; return { lease: { version: 'fixture', expiresAt } } },
      release: async () => { held = false },
    }),
    trainAdvance: async (_folder, destination, branch, parent, commit) => {
      guardedWrites += 1
      expect([held, destination, branch, parent]).toEqual([true, 'test/runtime', 'main', base])
      expect(ctx.projects.task(taskId)?.mergeRequest?.submission).toMatchObject({
        requestId: 'merge', head, pr, baseRef: 'main', actor,
        ...(automatic && { automatic: { approvalAt, repository: 'test/runtime', branch: 'feature' } }),
        train: { repository: 'test/runtime', base, commit, tree: git('rev-parse', commit + '^{tree}'), groupBase: base, groupHeads: [head] },
      })
      expect(git('rev-parse', commit + '^2')).toBe(head)
      advanceMain(commit)
      throw new gitOperations.CheckedMainPushRefused({
        code: 1, stdout: '', stderr: 'The connection ended before the guarded push response',
      }, 'refs/heads/main')
    },
  } : undefined
  let ctx = await core(dependencies, github, options, true)
  const decide = (id: string, request: string) => {
    const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
    return api.handlers['tasks.mergeDecision']!(id, request, true)
  }
  try {
    const fixture = setup(ctx, false)
    const task = fixture.task('Checked update')
    taskId = task.id
    const scope = 'project:' + task.projectId
    ctx.projects.setFolder(task.projectId, repo)
    ctx.projects.setAccess(task.projectId, 'full')
    const merger = ctx.nodes.self().id
    ctx.projects.setMerger(task.projectId, { nodeId: merger, agentId: 'merger', name: 'Merger' })
    const approved = ctx.projects.record(task.id, { status: 'Review', dispatchState: 'awaiting_merge', approvedHead: head,
      pr, branch: 'feature', pushRepo: 'test/runtime', ...(train && { reviewedAt: 1 }) })
    if (train) {
      const follower = fixture.task('Following update')
      ctx.projects.setReview(task.projectId, 'reviewer')
      ctx.projects.record(follower.id, { status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'reviewer', reviewedAt: 2,
        approvedHead: followerHead, pr: pr.replace(/1$/, '2'), branch: 'follower', pushRepo: 'test/runtime' })
      const worker = ctx.work as unknown as { startMergeTrain(task: Task, base: string, candidates: MergeTrainCandidate[]): Promise<MergeTrainCheck> }
      vi.spyOn(worker, 'startMergeTrain').mockImplementation(async (_task, _base, candidates) => {
        expect(candidates.map(candidate => candidate.heads)).toEqual([[head], [head, followerHead]])
        return { candidate: candidates[0]!, computer: 'Synthetic check computer', result: 'passed' }
      })
    }
    ctx.projects.recordMerge(approved, { id: 'merge', state: 'ready', head, pr, reason: '', summary: '' })
    await decide(task.id, 'superseded')
    expect([writes, guardedWrites]).toEqual([0, 0])
    if (automatic) {
      ctx.oplog.approveAtWindow(task.id, () => ctx.projects.record(task.id, { approvalBy: 'person', mergeApproval: { at: approvalAt } }))
      await ctx.work.checkMerges()
      expect([writes, guardedWrites]).toEqual([0, 0])
      ctx.projects.setMergeAfterApproval(task.projectId, true)
      await ctx.work.checkMerges()
    } else await decide(task.id, 'merge')
    const submissions = train ? [0, 1] : [1, 0]
    expect([writes, guardedWrites]).toEqual(submissions)
    const submission = ctx.projects.task(task.id)?.mergeRequest?.submission
    if (response === 'refused') {
      expect(submission).toBeUndefined()
      expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject({ state: 'blocked', reason: 'GitHub refused the merge' })
      expect(landed).toBeUndefined()
      return
    }
    expect(submission).toMatchObject({ requestId: 'merge', head, pr, baseRef: 'main', actor })
    if (lost) {
      expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject({ state: 'blocked', reason: expect.stringContaining('unconfirmed') })
      if (train) expect(submission?.train).toMatchObject({ commit: landed, tree, groupTree: tree })
      await ctx.fiber.dispose()
      ctx = await core(dependencies, github, options, true)
      expect(ctx.projects.task(task.id)?.mergeRequest?.submission).toEqual(submission)
      ctx.projects.setMergeAfterApproval(task.projectId, true)
      if (automatic) await ctx.work.checkMerges()
      else await decide(task.id, 'merge')
      expect([writes, guardedWrites]).toEqual(submissions)
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', mergeRequest: { state: 'blocked' } })
      closedWithoutMerge = true
      await ctx.work.checkMerges()
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', dispatchState: 'awaiting_merge', mergeRequest: { state: 'blocked', submission } })
      await expect(ctx.work.taskCompletion(ctx.projects.task(task.id)!)).rejects.toThrow('merge outcome is unconfirmed')
      closedWithoutMerge = false
      reported = true
      observedHead = base
      await ctx.work.checkMerges()
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', mergeRequest: { state: 'blocked' } })
      observedHead = head
      observedBase = 'other'
      await ctx.work.checkMerges()
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', mergeRequest: { state: 'blocked' } })
      observedBase = 'main'
      if (train) {
        observedTip = base
        await ctx.work.checkMerges()
        expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Review', mergeRequest: { state: 'blocked', submission } })
        observedTip = undefined
      }
      await ctx.work.checkMerges()
      expect(ctx.projects.task(task.id)).toMatchObject({ status: 'Done', mergeRequest: { state: 'merged', submission } })
      expect([writes, guardedWrites]).toEqual(submissions)
      return
    }

    expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject({ state: 'merged', head, checksPassed: 1, reason: '' })
    expect(landed).toBeDefined()
    expect(latest).not.toBe(landed)
    const rows = ctx.oplog.list(scope, VERIFIED_MAIN_MERGE)
    expect(rows).toEqual(response === 'with SHA' ? [{ id: landed, fields: { evidence: { repository: 'test/runtime', commit: landed, tree, taskId: task.id, pr } } }] : [])
    ctx.oplog.write(scope, 'project', task.projectId, { repository: { owner: 'test', name: 'runtime', revision: 1 } })
    const verified = (commit: string) => verifiedMergeTree(ctx, 'https://github.com/test/runtime.git', commit, () => false)
    expect(verified(landed!)).toBe(response === 'with SHA' ? tree : undefined)
    expect(verified(latest)).toBeUndefined()
  } finally { await ctx.fiber.dispose() }
})

it('allows approval while an update waits for the computer', async () => {
  const ctx = await core()
  try {
    const item = setup(ctx).task('Ready for approval')
    ctx.projects.record(item.id, { status: 'Review', result: 'Result' })
    ctx.nodes.updater = { updating: true, holdingStarts: true, applying: false, beforeWork: async () => true } as never
    await expect(ctx.work.approve(item.id)).resolves.toMatchObject({ status: 'Done' })
  } finally { await ctx.fiber.dispose() }
})

it.each(['missing worktree', 'missing path'] as const)('refuses to approve repository work with a %s', async condition => {
  const ctx = await core(undefined, undefined, undefined, true)
  try {
    const item = setup(ctx, false).task('Cannot find the change')
    ctx.projects.record(item.id, { status: 'Review', branch: 'task-branch',
      ...(condition === 'missing path' ? { worktree: join(dataDir, 'missing-worktree') } : {}) })
    await expect(ctx.work.approve(item.id)).rejects.toThrow('work folder is unavailable')
    await expect(ctx.work.approve(item.id, true)).rejects.toThrow('work folder is unavailable')
    expect(ctx.projects.task(item.id)).toMatchObject({ status: 'Review', branch: 'task-branch' })
    for (const eventPrefix of ['task.done', 'task.approved', 'merge.merged']) {
      expect((await ctx.log.query({ eventPrefix, taskId: item.id })).entries).toEqual([])
    }
  } finally { await ctx.fiber.dispose() }
})

it.each(['landed', 'not landed', 'different review'] as const)('checks Git proof for an already reviewed change (%s)', async scenario => {
  const ctx = await core()
  try {
    const worktree = testCheckout(dataDir)
    const run = (...args: string[]) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8' }).trim()
    const commit = (title: string) => {
      run('add', '.')
      run('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', title)
    }
    run('switch', '-qc', 'reviewed-task')
    writeFileSync(join(worktree, 'feature.txt'), 'The reviewed change.\n')
    commit('Task change')
    const head = run('rev-parse', 'HEAD')
    const reviewTree = run('rev-parse', 'HEAD^{tree}')
    run('switch', '-q', 'main')
    writeFileSync(join(worktree, 'other.txt'), 'A separate change.\n')
    if (scenario !== 'not landed') writeFileSync(join(worktree, 'feature.txt'), 'The reviewed change.\n')
    commit('Main change')
    const base = run('rev-parse', 'HEAD')
    const tree = run('rev-parse', 'HEAD^{tree}')
    run('switch', '-q', 'reviewed-task')
    const item = setup(ctx, false).task('Check approved changes in main')
    const reviewed = ctx.projects.record(item.id, {
      status: 'Review', worktree, branch: 'reviewed-task', reviewedBy: 'Reviewer', reviewedAt: Date.now(),
      ...(scenario === 'landed' ? {} : { approvedHead: head }), reviewTree: scenario === 'different review' ? tree : reviewTree,
    })

    expect(await ctx.work.repairEmptyApproval(reviewed)).toBe(scenario === 'landed')
    const saved = ctx.projects.task(item.id)!
    expect(saved.status).toBe(scenario === 'landed' ? 'Done' : 'Review')
    const checked = saved.proof?.find(each => each.label === 'Change checked in main')
    if (scenario === 'landed') {
      expect(checked).toMatchObject({ status: 'passed', tree, note: expect.stringContaining(`${head} into ${base}`) })
      expect(saved.approvedHead).toBe(head)
      const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
      try {
        const resave = api.handlers['tasks.update']!
        await expect(resave(item.id, { status: 'Done', name: 'Updated card' })).resolves.toMatchObject({ status: 'Done', name: 'Updated card' })
        ctx.projects.setFolder(item.projectId, worktree)
        run('switch', '-q', 'main')
        ctx.projects.record(item.id, { worktree: null })
        await expect(resave(item.id, { status: 'Done' })).resolves.toMatchObject({ status: 'Done', approvedHead: head })
      } finally { api.dispose() }
    } else {
      expect(checked).toBeUndefined()
      if (scenario === 'not landed') {
        // Older cards can have a Done status with an ordinary proof line. Verify Git again when their owner saves them.
        ctx.projects.record(item.id, { status: 'Done', proof: [{ status: 'passed', label: 'Change checked in main', tree,
          note: `Merging ${head} into ${base} leaves the base tree unchanged.`, at: Date.now() }] })
        const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
        try {
          await expect(api.handlers['tasks.update']!(item.id, { status: 'Done' })).resolves.toMatchObject({
            status: 'Review', completion: { kind: 'closed-without-merge' },
          })
        } finally { api.dispose() }
      }
    }
  } finally { await ctx.fiber.dispose() }
})

it('keeps the agent and wait in Backlog until every parent is Done', async () => {
  const ctx = await core()
  try {
    const { task } = setup(ctx)
    const parent = task('First')
    const child = task('After')
    const other = task('Also first')
    ctx.projects.record(parent.id, { status: 'In progress' })
    ctx.projects.record(other.id, { status: 'Review' })
    ctx.projects.updateTask(child.id, { parents: [parent.id, other.id] })
    await expect(ctx.work.assignAndStart(child.id)).rejects.toThrow(`Waits for ${parent.code}, ${other.code}; it starts when those are Done.`)
    expect(ctx.work.states()).toEqual([])
    expect(ctx.projects.task(child.id)).toMatchObject({ status: 'Backlog', agentId: child.agentId, parents: [parent.id, other.id], waitNotice: expect.stringContaining('Waits for') })
    ctx.projects.record(other.id, { status: 'Done' })
    expect(() => ctx.work.start(child.id)).toThrow(`Waits for ${parent.code}; it starts when that one is Done.`)
    ctx.projects.record(parent.id, { status: 'Done' })
    ctx.work.start(child.id)
    await until(() => ctx.projects.task(child.id)?.status === 'Review')
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each(['file', 'export', 'api'] as const)('waits for a missing %s on main and starts when it lands', async kind => {
  const repo = join(dataDir, 'repo')
  mkdirSync(repo)
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Test')
  git('config', 'user.email', 'test@example.com')
  git('commit', '--allow-empty', '-qm', 'Initial')
  const [reference, source] = {
    file: ['inbox.ts', 'export const inbox = true'],
    export: ['useInbox', 'export const useInbox = () => true'],
    api: ['inbox.proposals', "api.handle('inbox.proposals', () => [])"],
  }[kind]
  if (kind !== 'file') {
    writeFileSync(join(repo, 'inbox.ts'), kind === 'export' ? 'const useInbox = () => true\n' : "const refresh = () => call('inbox.proposals')\n")
    git('add', 'inbox.ts')
    git('commit', '-qm', 'Reference without an export or handler')
  }
  git('switch', '-qc', 'unmerged')
  writeFileSync(join(repo, 'inbox.ts'), source + '\n')
  git('add', 'inbox.ts')
  git('commit', '-qm', 'Unmerged prerequisite')
  const landed = git('rev-parse', 'HEAD')
  const ctx = await core()
  try {
    const { task, scout } = setup(ctx, false)
    const child = task('Read Inbox', 'Use ' + reference + '.')
    const producer = kind === 'export' ? ctx.projects.createTask({
      projectId: child.projectId, agentId: scout, name: 'Add useInbox', prompt: 'Implement useInbox.', files: ['inbox.ts'],
    }) : undefined
    ctx.projects.setFolder(child.projectId, testCheckout(dataDir, repo))
    let starts = 0
    reply = async function* (request) {
      starts++
      expect(readFileSync(join(request.workspace!.folder, 'inbox.ts'), 'utf8')).toContain(source)
      yield 'Finished'
    }
    ctx.work.start(child.id)
    expect(ctx.projects.task(child.id)?.status).toBe('Backlog')
    const notice = 'Waits for ' + reference + (producer ? ' from ' + producer.code : '')
    await until(() => ctx.projects.task(child.id)?.waitNotice === notice && ctx.work.states().length === 0)
    expect(ctx.projects.task(child.id)).toMatchObject({ status: 'Backlog', dispatchState: 'prerequisite_wait' })
    expect(ctx.projects.task(child.id)?.worktree).toBeUndefined()
    expect(starts).toBe(0)
    if (producer) expect(ctx.projects.task(child.id)?.parents).toEqual([producer.id])

    await ctx.plugin(Scheduler)
    if (kind === 'api') {
      await ctx.scheduler.look()
      await until(() => ctx.work.states().length === 0)
      expect(ctx.projects.task(child.id)).toMatchObject({ status: 'Backlog', waitNotice: notice })
    }
    git('update-ref', 'refs/heads/main', landed)
    if (producer) {
      expect(await ctx.scheduler.look()).not.toContain(child.id)
      expect(ctx.projects.task(child.id)?.waitNotice).toBe(notice)
      ctx.projects.record(producer.id, { status: 'Done' })
    }
    await until(() => ctx.projects.task(child.id)?.status === 'Review')
    expect(ctx.projects.task(child.id)?.waitNotice).toBeUndefined()
    expect(starts).toBe(1)
  } finally { await ctx.fiber.dispose() }
})

it('starts immediately after the person drops an unfinished wait', async () => {
  const ctx = await core()
  try {
    const { task } = setup(ctx)
    const parent = task('First')
    const child = task('After')
    ctx.projects.updateTask(child.id, { parents: [parent.id] })
    expect(() => ctx.work.start(child.id)).toThrow('Waits for')
    ctx.projects.updateTask(child.id, { parents: [] })
    ctx.work.start(child.id)
    await until(() => ctx.projects.task(child.id)?.status === 'Review')
  } finally {
    await ctx.fiber.dispose()
  }
})

it('lets a person start a task with its existing excluded assignee', async () => {
  const ctx = await core()
  try {
    const { scout, task } = setup(ctx)
    const item = task('Start with Scout')
    ctx.projects.update(item.projectId, { excludedBuildAgents: [ctx.nodes.self().id + ':' + scout] })

    await ctx.work.assignAndStart(item.id, { kind: 'person' })

    await until(() => ctx.projects.task(item.id)?.status === 'Review')
    expect(ctx.projects.task(item.id)).toMatchObject({ agentId: scout, startedBy: 'person:window' })
  } finally { await ctx.fiber.dispose() }
})

describe('automatic agent selection', () => {
  it.each(['reviewer reply', 'unknown reply', 'sole builder', 'no builders', 'incompatible builder', 'manual reviewer'])('%s respects the allowed candidates', async scenario => {
    const ctx = await core()
    try {
      ctx.bots.update(ctx.bots.list().find(bot => bot.name === 'Sparky')!.id, { runtime: 'fake', model: '' })
      const reviewer = ctx.bots.create({ name: 'Grok Reviewer', role: '  ReViEwEr  ', runtime: 'fake', model: '', instructions: '' })
      const builder = scenario === 'no builders' ? undefined : ctx.bots.create({ name: 'Builder', role: 'developer', runtime: scenario === 'incompatible builder' ? 'grok' : 'fake', model: '', instructions: '' })
      if (scenario.endsWith('reply')) ctx.bots.create({ name: 'Other Builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
      const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Build', goal: '' })
      const item = ctx.projects.createTask({ projectId: project.id, name: 'Build it', prompt: '', ownerNode: ctx.nodes.self().id, ...(scenario === 'manual reviewer' ? { agentId: reviewer.id } : {}) })
      const prompts: string[] = []
      reply = async function* (request) {
        prompts.push(request.messages.map(message => message.content).join('\n'))
        yield scenario === 'unknown reply' ? 'Unknown agent' : reviewer.name
      }
      if (scenario === 'no builders' || scenario === 'incompatible builder') {
        const notice = scenario === 'no builders'
          ? 'No agent on this computer can build it: add a builder here or choose another computer.'
          : 'No builder on this computer supports the project’s access level.'
        await expect(ctx.work.assignAndStart(item.id)).rejects.toThrow(notice)
        expect(ctx.projects.task(item.id)).toMatchObject({ status: 'Backlog', waitNotice: notice })
        expect(ctx.projects.task(item.id)?.agentId).toBeUndefined()
        expect(ctx.projects.task(item.id)?.agentName).toBeUndefined()
        expect(ctx.work.states()).toEqual([])
      } else {
        const chosen = scenario === 'manual reviewer' ? reviewer : builder!
        expect(await ctx.work.pickAgent(item.id)).toMatchObject({ agentId: chosen.id, agentName: chosen.name })
        expect(ctx.projects.task(item.id)?.agentId).toBe(chosen.id)
      }
      expect(prompts).toHaveLength(scenario.endsWith('reply') ? 1 : 0)
      if (prompts.length > 0) {
        expect(prompts[0]).toContain('- Builder: developer')
        expect(prompts[0]).toContain('- Other Builder: developer')
        expect(prompts[0]).not.toContain(reviewer.name)
      }
    } finally { await ctx.fiber.dispose() }
  })
})

describe('agents working their tasks', () => {
  let mergedSeed: string
  let mergedHead: string
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

  beforeAll(() => {
    mergedSeed = mkdtempSync(join(tmpdir(), 'perkos-work-merged-seed-'))
    git(mergedSeed, 'init', '-q', '-b', 'main')
    git(mergedSeed, 'config', 'user.name', 'Test')
    git(mergedSeed, 'config', 'user.email', 'test@example.com')
    writeFileSync(join(mergedSeed, 'file.txt'), 'merged\n')
    git(mergedSeed, 'add', '.')
    git(mergedSeed, 'commit', '-qm', 'Merged work')
    mergedHead = git(mergedSeed, 'rev-parse', 'HEAD')
  })

  afterAll(() => {
    if (mergedSeed) rmSync(mergedSeed, { recursive: true, force: true })
  })

  it('routes workflow review to its independent seat and waits for a person', async () => {
    const ctx = await core()
    try {
      const { task, seat, other, finishReview } = workflowSubmission(ctx)
      const current = ctx.projects.task(task.id)!
      const project = ctx.projects.project(task.projectId)!
      expect(ctx.work.reviewCandidates(current, project).map(({ agent }) => agent.id)).toEqual([seat.id])
      expect(ctx.work.reviewCandidates({ ...current, agentId: seat.id }, project)).toEqual([])
      const approve = vi.spyOn(ctx.work, 'approve')
      expect((await finishReview(other)).reviewApproval).toBeUndefined()
      const parked = await finishReview()
      expect(ctx.projects.taskStage(parked).kind).toBe('approve')
      expect(parked.reviewedBy).toBe(seat.name)
      expect(approve).not.toHaveBeenCalled()
      await expect(ctx.work.approve(task.id, true)).rejects.toThrow('Only a person')
      await expect(ctx.work.approve(task.id, false, { kind: 'sparky' })).rejects.toThrow('Only a person')
      await expect(ctx.work.approve(task.id, false, { kind: 'person' })).resolves.toMatchObject({ status: 'Done', approvalBy: 'person' })
    } finally { await ctx.fiber.dispose() }
  })

  it('returns a reviewer send-back to its builder with the accepted plan', async () => {
    const ctx = await core()
    try {
      const { task, builder, seat, finishReview } = workflowSubmission(ctx)
      const start = vi.spyOn(ctx.work, 'start').mockImplementation(() => undefined)
      const returned = await finishReview(seat, 'sent back')
      expect(returned).toMatchObject({
        status: 'Backlog', agentId: builder.id, planning: { state: 'accepted' },
        feedback: 'Correct the error handling.', feedbackBy: 'reviewer',
      })
      expect(returned.reviewApproval).toBeUndefined()
      expect(ctx.projects.taskStage(returned).kind).toBe('build')
      expect(start).toHaveBeenCalledWith(task.id, { kind: 'reviewer' })
    } finally { await ctx.fiber.dispose() }
  })

  it('publishes reviewed files only after human approval and checks evidence again on merge retry', async () => {
    const repo = join(dataDir, 'repo')
    cpSync(mergedSeed, repo, { recursive: true })
    git(repo, 'switch', '-qc', 'workflow')
    const pr = { number: 1, url: 'https://github.com/test/repo/pull/1', title: 'Workflow', state: 'OPEN' as const }
    const open = vi.fn(async () => pr)
    const find = vi.fn(async () => undefined)
    const github = vi.fn(async (_args: string[]): Promise<string> => { throw new Error('Unexpected GitHub call') })
    const ctx = await core({ open, find, view: async () => pr }, github)
    const push = vi.spyOn(gitOperations, 'gitPush').mockImplementation(folder => gitOperations.gitStatus(folder))
    try {
      const { task, finishReview } = workflowSubmission(ctx)
      const person = { kind: 'person' as const }
      ctx.projects.record(task.id, { worktree: repo, branch: 'workflow', pushRepo: 'test/repo' })
      writeFileSync(join(repo, 'file.txt'), 'reviewed\n')
      const tree = await reviewedTree(repo)
      ctx.projects.record(task.id, { reviewTree: tree })
      await finishReview()
      expect(open).not.toHaveBeenCalled()
      expect(push).not.toHaveBeenCalled()
      const shipped = await ctx.work.approve(task.id, false, person)
      expect(open).toHaveBeenCalledOnce()
      expect(push).toHaveBeenCalledOnce()
      expect(shipped).toMatchObject({ pr: pr.url, approvalBy: 'person', dispatchState: 'awaiting_merge', reviewApproval: { tree } })
      ctx.projects.setMerger(task.projectId, { nodeId: ctx.nodes.self().id, agentId: 'merger', name: 'Merger' })
      const blocked = { id: 'retry', state: 'blocked' as const, reason: MERGE_BASE_MOVED_STOP, head: shipped.approvedHead!, pr: pr.url, summary: '' }
      ctx.projects.recordMerge(shipped, blocked)

      await ctx.work.mergeDecision(task.id, 'retry', true, { kind: 'sparky' })
      expect(github).not.toHaveBeenCalled()
      await expect(ctx.work.mergeDecision(task.id, 'retry', true, person)).rejects.toThrow('Unexpected GitHub call')
      expect(github).toHaveBeenCalledOnce()
      ctx.projects.recordMerge(shipped, { ...blocked, state: 'retry', reason: MERGE_BASE_MOVED })
      github.mockImplementation(async args => {
        const repository = { full_name: 'test/repo' }
        if (args[1]?.endsWith('/pulls/1')) return JSON.stringify({
          state: 'open', mergeable: true, additions: 1, deletions: 1, title: pr.title,
          head: { sha: shipped.approvedHead, ref: 'workflow', repo: repository }, base: { ref: 'main', repo: repository },
        })
        if (args[1]?.includes('/check-runs')) return JSON.stringify({ check_runs: [] })
        if (args[1]?.endsWith('/status')) return JSON.stringify({ total_count: 0 })
        if (args[1]?.includes('/files?')) return JSON.stringify([{ filename: 'file.txt', patch: '+reviewed' }])
        if (args[1] === 'repos/test/repo') return JSON.stringify({ default_branch: 'main' })
        throw new Error('Unexpected GitHub call')
      })
      await ctx.work.checkMerges()
      expect(ctx.projects.task(task.id)?.mergeRequest).toMatchObject({ state: 'ready', head: shipped.approvedHead })
      expect(github.mock.calls.every(([args]) => !args.includes('PUT'))).toBe(true)
      ctx.projects.recordMerge(shipped, blocked)
      github.mockClear()
      writeFileSync(join(repo, 'file.txt'), 'changed after approval\n')
      await expect(ctx.work.mergeDecision(task.id, 'retry', true, person)).rejects.toThrow('needs another review')
      const invalidated = ctx.projects.task(task.id)!
      expect(invalidated.reviewApproval).toBeUndefined()
      expect(invalidated.approvalBy).toBeUndefined()
      expect(invalidated.dispatchState).toBeUndefined()
      expect(ctx.projects.taskStage(invalidated).kind).toBe('review')
      expect(github).not.toHaveBeenCalled()
      await expect(ctx.work.approve(task.id, false, person)).rejects.toThrow('current approval')
      expect(open).toHaveBeenCalledOnce()
    } finally {
      push.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('invalidates a parked workflow review when files change before publication', async () => {
    const repo = join(dataDir, 'repo')
    cpSync(mergedSeed, repo, { recursive: true })
    const ctx = await core()
    try {
      const { task, finishReview } = workflowSubmission(ctx)
      ctx.projects.record(task.id, { worktree: repo, branch: 'main', reviewTree: await reviewedTree(repo) })
      await finishReview()
      writeFileSync(join(repo, 'file.txt'), 'changed after review\n')
      await expect(ctx.work.approve(task.id, false, { kind: 'person' })).rejects.toThrow('needs another review')
      expect(ctx.projects.taskStage(ctx.projects.task(task.id)!).kind).toBe('review')
      expect(git(repo, 'rev-parse', 'HEAD')).toBe(mergedHead)
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['equal', 'changed', 'new', 'multiple', 'removed', 'committed', 'empty-commit', 'perkos', 'untracked-perkos', 'unavailable'] as const)('preserves merged task work when %s', async scenario => {
    const repo = join(dataDir, 'repo')
    // Copy before creating worktrees so each case owns its Git metadata and files.
    cpSync(mergedSeed, repo, { recursive: true })
    const headRefOid = mergedHead
    const pr = { state: 'MERGED', number: 1, url: 'https://github.com/test/repo/pull/1', title: 'Task', headRefOid: scenario === 'unavailable' ? undefined : headRefOid }
    const ctx = await core({ view: async () => pr } as unknown as PullRequests)
    await ctx.plugin(Log, { dataDir })
    try {
      const item = setup(ctx, false).task('Merge correction')
      ctx.projects.setFolder(item.projectId, repo)
      const folder = join(dataDir, 'worktrees', item.projectId, item.id)
      mkdirSync(join(dataDir, 'worktrees', item.projectId), { recursive: true })
      git(repo, 'worktree', 'add', '-qb', 'correction', folder)
      if (scenario === 'changed' || scenario === 'committed') writeFileSync(join(folder, 'file.txt'), 'correction\n')
      if (scenario === 'committed') git(folder, 'commit', '-qam', 'Correction after merge')
      if (scenario === 'empty-commit') git(folder, 'commit', '--allow-empty', '-qm', 'Local-only commit')
      if (scenario === 'new') writeFileSync(join(folder, 'new.txt'), 'new correction\n')
      if (scenario === 'multiple') {
        writeFileSync(join(folder, 'file.txt'), 'correction\n')
        writeFileSync(join(folder, 'new.txt'), 'new correction\n')
      }
      if (scenario === 'removed') rmSync(join(folder, 'file.txt'))
      if (scenario === 'perkos') {
        const excludes = git(folder, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude')
        writeFileSync(excludes, '.perkos/\n')
      }
      if (scenario === 'perkos' || scenario === 'untracked-perkos') {
        mkdirSync(join(folder, '.perkos'))
        writeFileSync(join(folder, '.perkos', 'agent.txt'), 'internal\n')
      }
      const before = git(folder, 'status', '--porcelain')
      ctx.projects.record(item.id, { status: 'Review', worktree: folder, branch: 'correction', pr: pr.url })
      await ctx.work.reconcilePullRequest(ctx.projects.task(item.id)!)
      const saved = ctx.projects.task(item.id)!
      expect(saved.status).toBe('Done')
      expect(existsSync(folder)).toBe(true)
      expect(saved.worktree).toBe(folder)
      const keepNotice = !['equal', 'perkos', 'empty-commit', 'untracked-perkos'].includes(scenario)
      const line = saved.proof?.find(line => line.label === 'Work kept')
      const journal = (await ctx.log.query({ eventPrefix: 'task.work_kept' })).entries.reverse()
      if (keepNotice) {
        expect(line?.note).toContain(folder)
        expect(journal).toEqual([expect.objectContaining({ taskId: item.id, data: { files: scenario === 'unavailable' ? null : scenario === 'multiple' ? 2 : 1, folder } })])
        if (scenario !== 'unavailable') expect(line?.note).toContain(`work that is not in the merge (${scenario === 'multiple' ? '2 files' : '1 file'}).`)
        expect(git(folder, 'status', '--porcelain')).toBe(before)
      } else {
        expect(line).toBeUndefined()
        expect(journal).toEqual([])
      }
      const keep = !['equal', 'perkos', 'unavailable'].includes(scenario)
      expect(await ctx.work.tidy(Date.now() + 24 * 60 * 60_000)).toBe(keep ? 0 : 1)
      expect(existsSync(folder)).toBe(keep)
      expect(ctx.projects.task(item.id)?.worktree).toBe(keep ? folder : undefined)
    } finally { await ctx.fiber.dispose() }
  })

  it.each([
    [{ kind: 'current' }, 'Already had the latest main.'],
    [{ kind: 'merged' }, 'Brought the latest main.'],
    [{ kind: 'dirty' }, 'Left as it was: the folder has unrecorded work.'],
    [{ kind: 'dirty', reason: 'Recording failed' }, 'Left as it was: Recording failed.'],
    [{ kind: 'conflicts', files: ['a', 'b'], kept: true }, 'Conflicts in 2 files left for the builder.'],
    [{ kind: 'conflicts', files: ['a', 'b'] }, 'Conflicts in 2 files, undone.'],
  ] satisfies [MergeBaseResult, string][])('explains the main update result %j', (result, message) => {
    expect(mergeBaseMessage(result)).toBe(message)
  })

  it.each(['Backlog', 'In progress', 'Review', 'Done'] as const)('journals a merge once from %s, separately from closing and approval', async status => {
    const pr = { state: 'MERGED', number: 1, url: 'https://github.com/test/repo/pull/1', title: 'Task', mergedAt: '2026-11-16T12:00:00Z', mergedBy: 'octocat' }
    const ctx = await core({ view: async () => pr } as unknown as PullRequests)
    await ctx.plugin(Log, { dataDir })
    try {
      const item = setup(ctx, false).task('Merge journal')
      ctx.projects.setFolder(item.projectId, dataDir)
      ctx.projects.record(item.id, { status, pr: pr.url }, { kind: 'person' })
      if (status === 'Review') {
        ctx.projects.record(item.id, { dispatchState: 'awaiting_merge' }, { kind: 'person' })
        ctx.projects.record(item.id, { dispatchState: 'awaiting_merge' }, { kind: 'person' })
      }
      await ctx.work.reconcilePullRequest(ctx.projects.task(item.id)!)
      await ctx.work.reconcilePullRequest({ ...item, pr: pr.url })
      const lines = (await ctx.log.query({ eventPrefix: 'task.' })).entries.reverse().filter(line => line.taskId === item.id)
      expect(lines.filter(line => line.event === 'task.approved')).toHaveLength(status === 'Review' ? 1 : 0)
      expect(lines.find(line => line.event === 'task.approved')?.by).toBe(status === 'Review' ? 'person:window' : undefined)
      expect(lines.filter(line => line.event === 'task.done')).toHaveLength(1)
      expect(lines.find(line => line.event === 'task.done')?.by).toBe(status === 'Done' ? 'person:window' : 'sparky')
      expect(lines.filter(line => line.event === 'task.pr_merged')).toEqual([expect.objectContaining({ data: { pr: pr.url, mergedAt: pr.mergedAt, mergedBy: pr.mergedBy } })])
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['Merged by the owner', 'Already merged'])('reconciles the owner notice %s', async notice => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const pr = { number: 1, url: 'https://github.com/test/repo/pull/1', title: 'Feature', state: 'MERGED' }
    const view = vi.fn(async () => pr)
    if (notice === 'Already merged') view.mockResolvedValueOnce({ ...pr, state: 'OPEN' })
    const ctx = await core({ view } as unknown as PullRequests)
    const blocker = { start: vi.fn(() => 5), stop: vi.fn() }
    ctx.work.keepComputerAwake(blocker)
    let finish!: (result: string) => void
    const mergeResult = new Promise<string>(resolve => { finish = resolve })
    try {
      const item = setup(ctx, false).task('Feature')
      ctx.projects.setFolder(item.projectId, dataDir)
      ctx.projects.setReview(item.projectId, 'reviewer')
      const current = ctx.projects.record(item.id, { status: 'Review', worktree: join(dataDir, 'absent-worktree'), pushRepo: 'test/repo', reviewAttempt: 'review' })
      // Isolate reconciliation from Git transport and the merge checks.
      vi.spyOn(ctx.work, 'approve').mockImplementation(async () => ctx.projects.record(item.id, { pr: pr.url, dispatchState: 'awaiting_merge', approvalBy: 'reviewer' }))
      const merge = vi.spyOn(ctx.work as unknown as { inMergeLine(): Promise<string> }, 'inMergeLine').mockReturnValue(mergeResult)
      const record = { id: 'review', projectId: item.projectId, taskId: item.id, round: 1, agentId: 'reviewer', agentName: 'Reviewer', nodeId: ctx.nodes.self().id, nodeName: 'Here', source: reviewSource(current), prompt: 'Review', state: 'queued' as const, note: '', createdAt: Date.now() }
      ctx.projects.createReview(record)
      ctx.projects.recordReview(record, { state: 'approved', finishedAt: Date.now() })
      expect(blocker.start).not.toHaveBeenCalled()
      await ctx.work.reviewTasks()
      await vi.advanceTimersByTimeAsync(0)
      expect(merge).toHaveBeenCalledOnce()
      expect(blocker.start).toHaveBeenCalledExactlyOnceWith('prevent-app-suspension')
      expect(blocker.stop).not.toHaveBeenCalled()
      finish(notice)
      await vi.advanceTimersByTimeAsync(0)
      expect(view).toHaveBeenCalledTimes(1)
      if (notice === 'Already merged') {
        await vi.advanceTimersByTimeAsync(4_999)
        expect(ctx.projects.task(item.id)?.status).toBe('Review')
        expect(view).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        expect(view).toHaveBeenCalledTimes(2)
      }
      expect(ctx.projects.task(item.id)?.status).toBe('Done')
      expect(blocker.stop).toHaveBeenCalledExactlyOnceWith(5)
    } finally {
      finish(notice)
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('reconciles on startup and unblocks a dependent task', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const pr = { state: 'MERGED', number: 1, url: 'https://github.com/test/repo/pull/1' }
    const view = vi.fn(async () => pr)
    const ctx = await core({ view } as unknown as PullRequests)
    try {
      await ctx.plugin(Scheduler)
      const start = vi.spyOn(ctx.work, 'start').mockImplementation(() => undefined)
      const { task } = setup(ctx)
      const parent = task('Merged before restart')
      const child = task('After the merge')
      ctx.projects.record(parent.id, { status: 'Review', dispatchState: 'awaiting_merge', pr: pr.url })
      ctx.projects.updateTask(child.id, { parents: [parent.id] })
      ctx.projects.setAutoRun(parent.projectId, true)
      await vi.advanceTimersByTimeAsync(9_999)
      expect(view).not.toHaveBeenCalled()
      expect(start).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(view).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(300)
      await vi.waitFor(() => {
        expect(ctx.projects.task(parent.id)?.status).toBe('Done')
        expect(start).toHaveBeenCalledWith(child.id, { kind: 'sparky' })
      })
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('uses the current task when a merge retry declines to run', async () => {
    const view = vi.fn()
    const ctx = await core({ view } as unknown as PullRequests)
    try {
      const item = setup(ctx, false).task('Approval withdrawn during retry')
      ctx.projects.setReview(item.projectId, 'reviewer')
      ctx.projects.setFolder(item.projectId, dataDir)
      ctx.projects.record(item.id, {
        status: 'Review', approvalBy: 'reviewer', reviewedBy: 'Reviewer', reviewedAt: Date.now() - 180_000,
        pr: 'https://github.com/test/repo/pull/1',
      })
      const retry = vi.spyOn(ctx.work as unknown as { mergeAgain(taskId: string): Promise<boolean> }, 'mergeAgain')
        .mockImplementation(async taskId => {
          ctx.projects.record(taskId, { status: 'Backlog', approvalBy: null, pr: null })
          return false
        })
      expect(await ctx.work.checkMerges()).toBe(0)
      expect(retry).toHaveBeenCalledWith(item.id, expect.any(Number))
      expect(view).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('holds a shared base recheck while the updater is draining', async () => {
    const ctx = await core()
    const fetch = vi.spyOn(mergeOperations, 'fetchMergeBase').mockResolvedValue('new-base')
    const check = vi.spyOn(mergeOperations, 'recheckMergeBase').mockResolvedValue(false)
    const updater = { draining: true, applying: false }
    try {
      const item = setup(ctx, false).task('Blocked by a shared base failure')
      ctx.projects.setFolder(item.projectId, dataDir)
      const at = Date.now() - BASE_PROBE_MS
      ctx.projects.record(item.id, {
        status: 'Review', pushRepo: 'test/repo',
        reviewNotice: `${mergeOperations.CHECKS_WITHOUT_CHANGE} Typecheck: missing types`,
        checksWithout: { key: 'types', base: 'old-base', checks: ['Typecheck'], firstError: 'missing types', at },
      })
      Object.assign(ctx.nodes, { updater })
      await ctx.work.recheckBase(item.projectId)
      expect(fetch).not.toHaveBeenCalled()
      expect(check).not.toHaveBeenCalled()

      updater.draining = false
      await ctx.work.recheckBase(item.projectId)
      expect(check).toHaveBeenCalledOnce()
    } finally {
      ctx.nodes.updater = undefined
      fetch.mockRestore()
      check.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it('reconciles merged work while an update waits', async () => {
    const pr = { state: 'MERGED', number: 1, url: 'https://github.com/test/repo/pull/1' }
    const ctx = await core({ view: async () => pr } as unknown as PullRequests)
    try {
      const parent = setup(ctx, false).task('Merged during an update')
      ctx.projects.setFolder(parent.projectId, dataDir)
      ctx.projects.record(parent.id, { status: 'Review', dispatchState: 'awaiting_merge', pr: pr.url })
      ctx.nodes.updater = { updating: true, holdingStarts: true, beforeWork: async () => true } as AutoUpdate
      expect(await ctx.work.checkMerges()).toBe(1)
      expect(ctx.projects.task(parent.id)?.status).toBe('Done')
    } finally { await ctx.fiber.dispose() }
  })

  it.each([true, false])('checks a Review branch with no recorded PR (merged match: %s)', async found => {
    const pr = { state: 'MERGED', number: 1, title: 'Feature', url: 'https://github.com/test/repo/pull/1' }
    const find = vi.fn(async () => found ? pr : undefined)
    const view = vi.fn(async () => pr)
    const ctx = await core({ find, view, open: async () => { throw new Error('Unexpected PR opening') } })
    try {
      const item = setup(ctx, false).task('Feature')
      ctx.projects.setReview(item.projectId, 'person')
      ctx.projects.setFolder(item.projectId, dataDir)
      ctx.projects.record(item.id, { status: 'Review', branch: 'feature', pushRepo: 'test/repo' })
      const before = ctx.projects.task(item.id)
      expect(await ctx.work.checkMerges()).toBe(found ? 1 : 0)
      expect(find).toHaveBeenCalledWith(dataDir, { github: 'test/repo', branch: 'feature' }, 'merged')
      if (found) {
        expect(view).toHaveBeenCalledWith(dataDir, pr.url)
        expect(ctx.projects.task(item.id)).toMatchObject({
          status: 'Done', pr: pr.url, proof: [expect.objectContaining({ label: 'Merged', note: pr.url })],
        })
      } else {
        expect(await ctx.work.checkMerges()).toBe(0)
        expect(find).toHaveBeenCalledTimes(1)
        expect(view).not.toHaveBeenCalled()
        expect(ctx.projects.task(item.id)).toEqual(before)
      }
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['app-merger', 'by-hand'] as const)('journals Done once for a merge via %s', async mergedVia => {
    const pr = { state: 'MERGED', number: 1, title: 'Change', url: 'https://github.com/test/repo/pull/1' }
    const ctx = await core({ view: async () => pr } as unknown as PullRequests)
    try {
      await ctx.plugin(Log, { dataDir })
      const { scout, task } = setup(ctx, false)
      const t = task('Approved change')
      ctx.projects.setFolder(t.projectId, dataDir)
      const approved = ctx.projects.record(t.id, { status: 'Review', dispatchState: 'awaiting_merge', pr: pr.url })
      if (mergedVia === 'app-merger') {
        ctx.projects.setMerger(t.projectId, { nodeId: ctx.nodes.self().id, agentId: scout, name: 'Scout' })
        ctx.projects.recordMerge(approved, { id: 'merge', head: 'head', pr: pr.url, summary: '', reason: '', state: 'merged', mergedAt: Date.now(), mergedBy: 'Merged by Scout' })
      }
      await ctx.work.reconcilePullRequest(approved)
      await ctx.work.reconcilePullRequest(approved)
      const { entries } = await ctx.log.query({ eventPrefix: 'task.done', taskId: t.id })
      expect(entries).toEqual([expect.objectContaining({ data: expect.objectContaining({
        mergedVia, createdAt: t.createdAt, leadMs: expect.any(Number), mergedAt: expect.any(Number),
      }) })])
    } finally { await ctx.fiber.dispose() }
  })

  it.each([false, true])('reconciles hand merges and holds open PRs with a reserved gap: %s', async takingGap => {
    const merged = { state: 'MERGED', number: 1, url: 'https://github.com/test/repo/pull/1' }
    const open = { state: 'OPEN', number: 2, url: 'https://github.com/test/repo/pull/2' }
    const view = vi.fn(async (_folder: string, url: string) => url === merged.url ? merged : open)
    const github = vi.fn()
    const ctx = await core({ view } as unknown as PullRequests, github)
    try {
      const { scout, task } = setup(ctx)
      const finished = task('Merged by hand')
      const pending = task('Still open')
      ctx.projects.setFolder(finished.projectId, dataDir)
      ctx.projects.setMerger(finished.projectId, { nodeId: ctx.nodes.self().id, agentId: scout, name: 'Scout' })
      ctx.projects.record(finished.id, { status: 'Review', dispatchState: 'awaiting_merge', pr: merged.url })
      ctx.projects.record(pending.id, { status: 'Review', dispatchState: 'awaiting_merge', pr: open.url })
      const holdMergeCheck = vi.fn()
      Object.assign(ctx.nodes, { updater: {
        draining: true, takingGap, holdForGap: () => takingGap, holdMergeCheck, check: vi.fn(async () => {}),
      } })
      expect(await ctx.work.checkMerges()).toBe(1)
      expect(ctx.projects.task(finished.id)).toMatchObject({ status: 'Done', mergeRequest: { state: 'merged' } })
      expect(ctx.projects.task(pending.id)).toMatchObject({ status: 'Review', dispatchState: 'awaiting_merge' })
      expect(holdMergeCheck.mock.calls).toEqual([[pending.id]])
      expect(github).not.toHaveBeenCalled()
    } finally { ctx.nodes.updater = undefined; await ctx.fiber.dispose() }
  })

  it.each([false, true])('records a closed and merged PR through the merger API during a drain (remote owner: %s)', async remote => {
    const pr = 'https://github.com/test/repo/pull/1'
    const github = vi.fn(async () => JSON.stringify({ state: 'closed', merged: true, head: { sha: 'head' } }))
    const ctx = await core(undefined, github)
    try {
      const { scout, task } = setup(ctx)
      const item = task('Manual merge')
      ctx.projects.setMerger(item.projectId, { nodeId: ctx.nodes.self().id, agentId: scout, name: 'Scout' })
      if (remote) ctx.projects.reassign(item.id, { ownerNode: 'another-computer', ownerName: 'Laptop', agentId: 'other-agent', agentName: 'Other agent' })
      const owns = vi.spyOn(ctx.projects, 'owns').mockReturnValue(true)
      try {
        ctx.projects.record(item.id, { status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'person', pr, pushRepo: 'test/repo', approvedHead: 'head' })
      } finally { owns.mockRestore() }
      const holdMergeCheck = vi.fn()
      Object.assign(ctx.nodes, { updater: { draining: true, holdMergeCheck } })
      expect(await ctx.work.checkMerges()).toBe(remote ? 0 : 1)
      expect(ctx.projects.task(item.id)).toMatchObject({
        status: remote ? 'Review' : 'Done',
        mergeRequest: { state: 'merged', pr, head: 'head' },
      })
      expect(github.mock.calls).toEqual([[['api', 'repos/test/repo/pulls/1']]])
      expect(holdMergeCheck).not.toHaveBeenCalled()
    } finally { ctx.nodes.updater = undefined; await ctx.fiber.dispose() }
  })

  it.each([
    { label: 'merged', state: 'closed', merged: true },
    { label: 'closed', state: 'closed', merged: false },
    { label: 'open', state: 'open', merged: false },
  ])('checks a remote earlier approval whose PR is $label before taking the merge turn', async ({ state, merged }) => {
    const pr = 'https://github.com/test/repo/pull/1'
    const github = vi.fn(async () => JSON.stringify({ state, merged }))
    const ctx = await core(undefined, github)
    try {
      const { scout, task } = setup(ctx, false)
      const earlier = task('Earlier approval')
      const later = task('Later approval')
      ctx.projects.setMerger(earlier.projectId, { nodeId: 'merger', agentId: scout, name: 'Merger' })
      ctx.projects.reassign(earlier.id, { ownerNode: 'another-computer', ownerName: 'Laptop' })
      ctx.oplog.write(`project:${earlier.projectId}`, 'task', earlier.id, {
        status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'reviewer', reviewedAt: 1, pr,
      })
      const approved = ctx.projects.record(later.id, {
        status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'reviewer', reviewedAt: 2,
      })
      const merge = vi.fn(async () => {})
      const stopped = new Error('Stop after observing the wait')
      const waiting = vi.fn(() => {
        ctx.work['mergeCheckStops'].get(later.id)?.forEach(controller => controller.abort(stopped))
      })
      const attempt = ctx.work['inMergeLine'](approved, options => options.runAttempt!(merge, () => {}, waiting))
      if (state === 'open') {
        await expect(attempt).rejects.toBe(stopped)
        const holder = earlier.code ?? earlier.id
        expect(waiting).toHaveBeenCalledExactlyOnceWith(`Waiting for the project merge turn (held by ${holder}).`, {
          since: expect.any(Number), holder,
        })
        expect(merge).not.toHaveBeenCalled()
      } else {
        await expect(attempt).resolves.toBeUndefined()
        expect(waiting).not.toHaveBeenCalled()
        expect(merge).toHaveBeenCalledOnce()
      }
      expect(github.mock.calls).toEqual([[['api', 'repos/test/repo/pulls/1']]])
      expect(ctx.projects.task(earlier.id)?.dispatchState).toBe('awaiting_merge')
    } finally { await ctx.fiber.dispose() }
  })

  it('defers a remote reviewer merge to its reachable owner until it reports a fallback', async () => {
    const github = vi.fn(async () => { throw new Error('GitHub unavailable') })
    const ctx = await core(undefined, github)
    try {
      const { scout, task } = setup(ctx)
      const remote = task('Owned elsewhere')
      ctx.projects.setMerger(remote.projectId, { nodeId: ctx.nodes.self().id, agentId: scout, name: 'Scout' })
      ctx.projects.reassign(remote.id, { ownerNode: 'another-computer', ownerName: 'Laptop', agentId: 'other-agent', agentName: 'Other agent' })
      vi.spyOn(ctx.nodes, 'reachable').mockReturnValue(new Set(['another-computer']))
      const recordFromOwner = (record: Parameters<Projects['record']>[1]): void => {
        const owns = vi.spyOn(ctx.projects, 'owns').mockReturnValue(true)
        try { ctx.projects.record(remote.id, record) } finally { owns.mockRestore() }
      }
      recordFromOwner({ status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'reviewer', pr: 'https://github.com/test/repo/pull/1' })
      await ctx.work.checkMerges()
      expect(github).not.toHaveBeenCalled()
      // Apply the owner's notice as it would arrive from the other computer.
      recordFromOwner({ reviewNotice: 'Waiting for you: GitHub is unavailable' })
      await ctx.work.checkMerges()
      expect(github).toHaveBeenCalledTimes(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('holds the merger back from a conflict its own computer is resolving as owner', async () => {
    const github = vi.fn(async () => { throw new Error('GitHub unavailable') })
    const ctx = await core(undefined, github)
    try {
      const { scout, task } = setup(ctx)
      const own = task('Owned here')
      ctx.projects.setReview(own.projectId, 'reviewer')
      ctx.projects.setMerger(own.projectId, { nodeId: ctx.nodes.self().id, agentId: scout, name: 'Scout' })
      ctx.projects.record(own.id, { status: 'Review', dispatchState: 'awaiting_merge', approvalBy: 'reviewer', pr: 'https://github.com/test/repo/pull/1', pushRepo: 'test/repo', reviewNotice: 'Bringing the latest main into it: it conflicts with main.' })
      const prepare = (): Promise<void> => (ctx.work as unknown as { prepareMerge(project: unknown, task: unknown): Promise<void> }).prepareMerge(ctx.projects.project(own.projectId), ctx.projects.task(own.id))
      await prepare()
      expect(github).not.toHaveBeenCalled()
      expect(ctx.projects.task(own.id)?.mergeRequest).toBeUndefined()
      // Once the owner waits for the person, the merger looks at it again.
      ctx.projects.record(own.id, { reviewNotice: 'Waiting for you: the latest main could not be brought in: offline.' })
      await prepare().catch(() => undefined)
      expect(github).toHaveBeenCalledTimes(1)
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps awaiting-merge checks unthrottled during an update wait and skips Done and other computers', async () => {
    const view = vi.fn(async () => ({ state: 'MERGED' as const, number: 1, url: 'https://github.com/test/repo/pull/1' }))
    const ctx = await core({ view } as unknown as PullRequests)
    try {
      ctx.nodes.updater = { updating: true, holdingStarts: true, applying: false, beforeWork: async () => true } as never
      const { task } = setup(ctx, false)
      const waiting = task('Approved')
      ctx.projects.setFolder(waiting.projectId, dataDir)
      const pr = 'https://github.com/test/repo/pull/1'
      ctx.projects.record(waiting.id, { status: 'Review', dispatchState: 'awaiting_merge', pr })
      ctx.projects.record(task('Finished').id, { status: 'Done', pr })
      const remote = task('Remote')
      ctx.projects.record(remote.id, { status: 'Review', pr })
      ctx.projects.reassign(remote.id, { ownerNode: 'another-computer', ownerName: 'Other', agentId: 'other-agent', agentName: 'Other agent' })
      view.mockRejectedValueOnce(new Error('Offline')).mockRejectedValueOnce(new Error('Offline'))
      await ctx.work.checkMerges()
      expect(await ctx.work.checkMerges()).toBe(1)
      expect(ctx.projects.task(waiting.id)?.status).toBe('Done')
      expect(view).toHaveBeenCalledTimes(3)
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['Review', 'Backlog'] as const)('finishes merged work in %s and clears its notice and error', async status => {
    const view = vi.fn(async () => ({ state: 'MERGED' as const, number: 1, url: 'https://github.com/test/repo/pull/1' }))
    const ctx = await core({ view } as unknown as PullRequests)
    try {
      const item = setup(ctx, false).task('Already merged')
      ctx.projects.setFolder(item.projectId, dataDir)
      ctx.projects.record(item.id, { status, dispatchState: 'held', pr: 'https://github.com/test/repo/pull/1', reviewNotice: 'Waiting for the person', error: 'Old error' })
      expect(await ctx.work.checkMerges()).toBe(1)
      expect(ctx.projects.task(item.id)).toMatchObject({ status: 'Done' })
      expect(ctx.projects.task(item.id)?.reviewNotice).toBeUndefined()
      expect(ctx.projects.task(item.id)?.error).toBeUndefined()
      expect(ctx.projects.task(item.id)?.dispatchState).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it.each(['OPEN', 'CLOSED', 'unreadable'] as const)('preserves other work when the PR is %s and limits reads to two minutes', async state => {
    const view = vi.fn(async () => {
      if (state === 'unreadable') throw new Error('Offline')
      return { state, number: 1, url: 'https://github.com/test/repo/pull/1' }
    })
    const ctx = await core({ view } as unknown as PullRequests)
    const clock = vi.spyOn(Date, 'now')
    try {
      const item = setup(ctx, false).task('Still waiting')
      ctx.projects.setFolder(item.projectId, dataDir)
      ctx.projects.record(item.id, { status: 'Review', dispatchState: 'held', pr: 'https://github.com/test/repo/pull/1', reviewNotice: 'Person decided.', error: 'Keep this' })
      const before = ctx.projects.task(item.id)
      const start = Date.now()
      clock.mockReturnValue(start)
      await ctx.work.checkMerges()
      clock.mockReturnValue(start + 119_999)
      await ctx.work.checkMerges()
      expect(view).toHaveBeenCalledTimes(1)
      clock.mockReturnValue(start + 120_000)
      await ctx.work.checkMerges()
      expect(view).toHaveBeenCalledTimes(2)
      expect(ctx.projects.task(item.id)).toEqual(before)
    } finally { clock.mockRestore(); await ctx.fiber.dispose() }
  })

  it('stops a builder before finishing merged work and stays Done when the run settles', async () => {
    const view = vi.fn(async () => ({ state: 'MERGED' as const, number: 1, url: 'https://github.com/test/repo/pull/1' }))
    const ctx = await core({ view } as unknown as PullRequests)
    let release: (() => void) | undefined
    let request: RuntimeChatRequest | undefined
    reply = async function* (input) {
      request = input
      await new Promise<void>(resolve => { release = resolve })
      yield 'Late answer'
    }
    try {
      const item = setup(ctx).task('Building again')
      ctx.work.start(item.id)
      await until(() => request !== undefined)
      ctx.projects.record(item.id, { pr: 'https://github.com/test/repo/pull/1' })
      expect(await ctx.work.checkMerges()).toBe(1)
      expect(request?.signal?.aborted).toBe(true)
      release!()
      await until(() => ctx.work.states().length === 0)
      expect(ctx.projects.task(item.id)?.status).toBe('Done')
      expect(ctx.projects.task(item.id)?.error).toBeUndefined()
    } finally { release?.(); await ctx.fiber.dispose() }
  })
  it.each(['moved', 'conflicts', 'offline', 'dirty-moved', 'dirty-conflicts', 'dirty-retry', 'dirty-deferred', 'current', 'cannot-record'] as const)('updates a sent-back task without a pull request when main is %s', async (scenario) => {
    const repo = join(dataDir, 'repo')
    const origin = join(dataDir, 'origin.git')
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(dataDir, 'init', '-q', '--bare', '-b', 'main', origin)
    git(dataDir, 'clone', '-q', origin, repo)
    git(repo, 'config', 'user.name', 'Test')
    git(repo, 'config', 'user.email', 'test@example.com')
    writeFileSync(join(repo, 'shared.txt'), 'original\n')
    writeFileSync(join(repo, 'tracked.txt'), 'initial tracked work')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'Initial')
    git(repo, 'push', '-qu', 'origin', 'main')
    const ctx = await core()
    try {
      await ctx.plugin(Log, { dataDir })
      const { task } = setup(ctx, false)
      const item = task('First')
      ctx.projects.setFolder(item.projectId, repo)
      ctx.work.start(item.id)
      await expect.poll(() => ctx.work.states().length === 0 && ctx.projects.task(item.id)?.status === 'Review', { timeout: workTimeout }).toBe(true)
      const saved = ctx.projects.task(item.id)!
      expect(saved.pr).toBeUndefined()
      if (scenario === 'conflicts' || scenario === 'dirty-conflicts') {
        writeFileSync(join(saved.worktree!, 'shared.txt'), 'task change\n')
        if (scenario === 'conflicts') git(saved.worktree!, 'commit', '-qam', 'Task change')
      }
      if (scenario.startsWith('dirty') || scenario === 'cannot-record') {
        writeFileSync(join(saved.worktree!, 'new.txt'), 'new work')
        writeFileSync(join(saved.worktree!, 'tracked.txt'), 'changed tracked work')
        git(saved.worktree!, 'add', 'tracked.txt')
        mkdirSync(join(saved.worktree!, '.perkos'), { recursive: true })
        writeFileSync(join(saved.worktree!, '.perkos', 'private.txt'), 'private proof')
      }
      if (scenario === 'cannot-record') writeFileSync(join(saved.worktree!, 'secret.txt'), ['OPENAI_API_KEY=', 'sk', '-', 'abcdefghijklmnopqrstuvwxyz0123456789'].join(''))
      writeFileSync(join(repo, 'shared.txt'), 'main change\n')
      git(repo, '-c', 'user.email=test@example.com', 'commit', '-qam', 'Main moved')
      git(repo, 'push', '-q', 'origin', 'main')
      const main = git(repo, 'rev-parse', 'HEAD')
      if (scenario === 'offline') rmSync(origin, { recursive: true })
      if (scenario === 'current') git(saved.worktree!, 'merge', '--ff-only', 'main')
      let content = ''
      let prompt = ''
      let head = ''
      reply = async function* (request) {
        content = readFileSync(join(request.workspace!.folder, 'shared.txt'), 'utf8')
        if (scenario.startsWith('dirty')) {
          expect(readFileSync(join(request.workspace!.folder, 'new.txt'), 'utf8')).toBe('new work')
          expect(readFileSync(join(request.workspace!.folder, 'tracked.txt'), 'utf8')).toBe('changed tracked work')
          expect(readFileSync(join(request.workspace!.folder, '.perkos', 'private.txt'), 'utf8')).toBe('private proof')
          expect(git(request.workspace!.folder, 'ls-files', '.perkos')).toBe('')
        }
        prompt = request.messages.at(-1)!.content
        head = git(request.workspace!.folder, 'rev-parse', 'HEAD')
        yield 'Finished'
      }
      if (scenario === 'dirty-retry' || scenario === 'dirty-deferred') {
        ctx.projects.recordBuild(item.id, {
          status: 'Backlog', dispatchState: 'prerequisite_wait', feedback: 'Try again', feedbackBy: 'person', sizeRepair: 'retried',
        })
        const updater = { holdingStarts: true, beforeWork: async () => true }
        if (scenario === 'dirty-deferred') ctx.nodes.updater = updater as never
        ctx.work.start(item.id, { kind: 'person' })
        if (scenario === 'dirty-deferred') {
          expect(ctx.projects.task(item.id)).toMatchObject({ status: 'In progress', dispatchState: 'after_update' })
          expect((await ctx.log.query({ eventPrefix: 'task.start_deferred' })).entries).toHaveLength(1)
          expect(ctx.work.states()).toEqual([])
          updater.holdingStarts = false
          updater.beforeWork = async () => false
          ctx.nodes.publishVersion()
        }
      } else ctx.work.sendBack(item.id, 'Try again')
      if (scenario === 'offline' || scenario === 'cannot-record') {
        await until(() => ctx.projects.task(item.id)?.dispatchState === 'failed' && ctx.work.states().length === 0)
        const stopped = ctx.projects.task(item.id)!
        expect(stopped).toMatchObject({ status: 'Backlog', error: expect.stringContaining('Then press Start.') })
        expect(stopped.error).toContain(scenario === 'cannot-record' ? 'Possible secret in secret.txt:1' : 'Check access to the project’s Git remote')
        expect(stopped.error).not.toMatch(/[\r\n]/)
        expect(needsYou(ctx.projects.project(item.projectId)!, [stopped])).toEqual([
          expect.objectContaining({ taskId: item.id, reason: 'Stopped trying: ' + stopped.error }),
        ])
        expect(prompt).toBe('')
        expect(readFileSync(join(saved.worktree!, 'shared.txt'), 'utf8')).toBe('original\n')
        if (scenario === 'cannot-record') {
          expect(git(saved.worktree!, 'diff', '--cached', '--name-only')).toBe('tracked.txt')
          expect(readFileSync(join(saved.worktree!, 'secret.txt'), 'utf8')).toContain('OPENAI_API_KEY=')
        }
        ctx.projects.setAutoRun(item.projectId, true)
        await ctx.plugin(Scheduler)
        for (let pass = 0; pass < 2; pass++) expect(await ctx.scheduler.look()).not.toContain(item.id)
        expect(ctx.projects.task(item.id)?.error).toBe(stopped.error)
        expect((await ctx.log.query({ eventPrefix: 'task.start_refused' })).entries).toEqual([
          expect.objectContaining({ taskId: item.id, msg: stopped.error }),
        ])
        return
      }
      await until(() => ctx.work.states().length === 0 && ctx.projects.task(item.id)?.status === 'Review')
      expect(prompt).toContain('Try again')
      if (!scenario.includes('conflicts')) {
        if (!scenario.startsWith('dirty')) expect(head).toBe(main)
        else expect(git(saved.worktree!, 'merge-base', '--is-ancestor', main, head)).toBe('')
        expect(content).toBe('main change\n')
      } else if (scenario === 'conflicts' || scenario === 'dirty-conflicts') {
        expect(content).toContain('<<<<<<<')
        expect(prompt).toContain('shared.txt')
        expect(prompt).toContain('conflict')
      }
      expect((await ctx.log.query({ eventPrefix: 'task.merged_main' })).entries.reverse()).toEqual([
        expect.objectContaining({ msg: scenario === 'current' ? 'Already had the latest main.' : scenario.includes('conflicts') ? 'Conflicts in 1 files left for the builder.' : 'Brought the latest main.' }),
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  }, 30_000)

  it.each(['removed', 'still present'] as const)('starts the builder for a refused test fixture and handles the next hand-in (%s)', async outcome => {
    const ctx = await core()
    try {
      await ctx.plugin(Roster)
      await ctx.plugin(Coordinator)
      await ctx.plugin(ProjectChat)
      await ctx.plugin(Repair, { everyMs: 0 })
      const { task } = setup(ctx)
      const item = task('Clean up test output')
      ctx.projects.setReview(item.projectId, 'person')
      const repo = ctx.projects.project(item.projectId)!.folder!
      const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
      git(repo, 'config', 'user.name', 'Test')
      git(repo, 'config', 'user.email', 'test@example.com')
      const settled = async () => {
        await until(() => ctx.work.states().length === 0)
        const current = ctx.projects.task(item.id)
        expect(current?.error).toBeUndefined()
        expect(current?.status).toBe('Review')
      }
      ctx.work.start(item.id)
      await settled()
      const { worktree: folder, branch } = ctx.projects.task(item.id)!
      const original = git(folder!, 'rev-parse', 'HEAD')
      const fixture = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')
      const file = 'tests/fixture.test.ts'
      const another = 'tests/another.test.ts'
      mkdirSync(join(folder!, 'tests'))
      writeFileSync(join(folder!, file), `// First version\n${fixture}\n`)

      const refused = await ctx.work.approve(item.id, true)
      expect(reviewExit(refused.reviewNotice).kind).toBe('send back')
      expect(refused.reviewNotice).toContain(`${file}:2`)
      expect(refused.reviewNotice).not.toContain(fixture)
      const dirty = `// Updated fixture\n\n${fixture}\n${fixture}\n`
      writeFileSync(join(folder!, file), dirty)
      writeFileSync(join(repo, 'main.txt'), 'Main moved\n')
      git(repo, 'add', 'main.txt')
      git(repo, 'commit', '-qm', 'Main moved')
      const main = git(repo, 'rev-parse', 'HEAD')
      const notes = vi.spyOn(ctx.projectChat, 'note')
      const prompt: string[] = []
      const clean = "const fixture = ['-----BEGIN ', 'PRIVATE KEY-----'].join('')\n"
      reply = async function* (request) {
        prompt.push(request.messages.at(-1)!.content)
        const workspace = request.workspace!.folder
        expect(workspace).toBe(folder)
        expect(git(workspace, 'rev-parse', 'HEAD')).toBe(original)
        expect(git(workspace, 'status', '--porcelain', '--untracked-files=all')).toBe(`?? ${file}`)
        expect(readFileSync(join(workspace, file), 'utf8')).toBe(dirty)
        writeFileSync(join(workspace, file), clean)
        if (outcome === 'still present') writeFileSync(join(workspace, another), `// Moved here\n${fixture}\n`)
        yield 'Finished the fixture update.'
      }
      await ctx.repair.pass()
      await settled()
      expect(prompt).toHaveLength(1)
      expect(prompt[0]).toContain(`${file}:3,4`)
      expect(prompt[0]).toContain('build it at run time')
      expect(prompt[0]).not.toContain(fixture)
      const repairNotice = notes.mock.calls.find(([, text]) => text.includes('Possible secret at'))?.[1]
      expect(repairNotice).toContain(`${file}:3,4`)
      expect(repairNotice).not.toContain(fixture)
      expect(git(folder!, 'rev-parse', 'HEAD')).toBe(original)
      expect(git(repo, 'rev-parse', branch!)).toBe(original)

      if (outcome === 'still present') {
        const blocked = await ctx.work.approve(item.id, true)
        expect(reviewExit(blocked.reviewNotice).kind).toBe('person')
        await ctx.repair.pass()
        const questions = ctx.coordinator.messages(item.projectId).filter(message => message.kind === 'question' && message.to === 'person')
        expect(questions).toEqual([expect.objectContaining({ detail: expect.stringContaining(`${another}:2`) })])
        expect(questions[0]?.detail).not.toContain(fixture)
        expect(ctx.work.states()).toEqual([])
        expect(git(folder!, 'rev-parse', 'HEAD')).toBe(original)
        return
      }

      let recorded: string | undefined
      reply = async function* (request) {
        const workspace = request.workspace!.folder
        expect(git(workspace, 'merge-base', 'HEAD', main)).toBe(main)
        recorded = git(workspace, 'show', `HEAD:${file}`)
        yield 'Checked the fixture against the latest main.'
      }
      ctx.work.sendBack(item.id, 'Check the fixture against the latest main.')
      await settled()
      expect(recorded).toBe(clean.trim())
      expect(git(folder!, 'status', '--porcelain')).toBe('')
      expect(await ctx.work.approve(item.id)).toMatchObject({
        status: 'Review', completion: { kind: 'closed-without-merge' },
      })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('records the moved task folder when a restart is requested while the legacy checkout moves', async () => {
    const repo = join(dataDir, 'repo')
    const origin = join(dataDir, 'origin.git')
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(dataDir, 'init', '-q', '--bare', '-b', 'main', origin)
    git(dataDir, 'clone', '-q', origin, repo)
    writeFileSync(join(repo, 'shared.txt'), 'original')
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Initial')
    git(repo, 'push', '-qu', 'origin', 'main')
    const ctx = await core()
    const realAdd = gitOperations.worktreeAdd
    const add = vi.spyOn(gitOperations, 'worktreeAdd')
    try {
      const { task } = setup(ctx, false)
      const item = task('Move during restart')
      ctx.projects.setFolder(item.projectId, repo)
      const legacy = join(dataDir, 'worktrees', item.projectId, item.id)
      const { worktreePath, branch, startCommit } = await realAdd({
        repoPath: repo, dataDir, projectId: item.projectId, taskId: item.id, shortId: item.id.slice(0, 8), name: item.name,
      })
      mkdirSync(dirname(legacy), { recursive: true })
      git(repo, 'worktree', 'move', worktreePath, legacy)
      ctx.projects.record(item.id, { worktree: legacy, branch, diffStart: startCommit })
      const saved: (string | undefined)[] = []
      add.mockImplementation(async options => {
        saved.push(options.savedPath)
        const result = await realAdd(options)
        // A restart is requested while Git finishes moving the folder.
        if (saved.length === 1) ctx.work.sendBack(item.id, 'Restart now', 'reviewer')
        return result
      })
      reply = async function* () { yield 'Finished' }
      ctx.work.start(item.id)
      await until(() => saved.length >= 2)
      expect(existsSync(legacy)).toBe(false)
      expect(saved).toEqual([legacy, worktreePath])
      await until(() => ctx.work.states().length === 0)
      expect(ctx.projects.task(item.id)?.worktree).toBe(worktreePath)
    } finally {
      add.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it.each(['clean', 'dirty'])('isolates new work and keeps a legacy task working through a %s restart and approval', async restart => {
    const repo = join(dataDir, 'repo')
    const origin = join(dataDir, 'origin.git')
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(dataDir, 'init', '-q', '--bare', '-b', 'main', origin)
    git(dataDir, 'clone', '-q', origin, repo)
    writeFileSync(join(repo, 'shared.txt'), 'original')
    const command = 'node -e "process.exit(0)"'
    writeFileSync(join(repo, 'perkos.json'), JSON.stringify({ setup: command, checks: [command] }))
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Initial')
    git(repo, 'push', '-qu', 'origin', 'main')
    git(repo, 'config', 'user.name', 'Test')
    git(repo, 'config', 'user.email', 'test@example.com')
    const ctx = await core()
    await ctx.plugin(Log, { dataDir })
    try {
      const { task } = setup(ctx, false)
      const first = task('First')
      const other = ctx.bots.create({ name: 'Other', role: '', runtime: 'fake', model: '', instructions: '' })
      const second = ctx.projects.createTask({ projectId: first.projectId, name: 'Second', agentId: other.id })
      ctx.projects.setFolder(first.projectId, repo)
      ctx.projects.setAccess(first.projectId, 'full')
      const legacy = join(dataDir, 'worktrees', first.projectId, first.id)
      const { worktreePath, branch, startCommit } = await gitOperations.worktreeAdd({
        repoPath: repo, dataDir, projectId: first.projectId, taskId: first.id, shortId: first.id.slice(0, 8), name: first.name,
      })
      mkdirSync(dirname(legacy), { recursive: true })
      git(repo, 'worktree', 'move', worktreePath, legacy)
      ctx.projects.record(first.id, { worktree: legacy, branch, diffStart: startCommit })
      writeFileSync(join(legacy, 'shared.txt'), 'first task change')
      const requests: RuntimeChatRequest[] = []
      const releases: (() => void)[] = []
      reply = async function* (request) {
        requests.push(request)
        await new Promise<void>(resolve => releases.push(resolve))
        yield 'Finished'
      }
      ctx.work.start(first.id)
      ctx.work.start(second.id)
      await expect.poll(() => requests.length, { timeout: workTimeout }).toBe(2)
      const a = ctx.projects.task(first.id)!
      const b = ctx.projects.task(second.id)!
      expect(a.worktree).toBe(legacy)
      expect(b.worktree).toBe(join(temp, 'data-worktrees', second.projectId, second.id))
      expect(a.branch).toBe(`perkos/first-${first.id.slice(0, 8)}`)
      expect(b.branch).toBe(`perkos/second-${second.id.slice(0, 8)}`)
      expect(git(repo, 'config', '--get', `branch.${a.branch}.perkos-base`)).toBe('origin/main')
      expect(a.worktree).not.toBe(b.worktree)
      expect(a.branch).not.toBe(b.branch)
      for (const saved of [a, b]) {
        expect(git(saved.worktree!, 'branch', '--show-current')).toBe(saved.branch)
        const request = requests.find(item => item.workspace?.folder === saved.worktree)
        expect(request?.workspace?.access).toBe('full')
        expect(request?.messages.at(-1)?.content).toContain(saved.worktree)
      }
      expect(readFileSync(join(b.worktree!, 'shared.txt'), 'utf8')).toBe('original')
      expect(readFileSync(join(repo, 'shared.txt'), 'utf8')).toBe('original')
      releases.forEach(release => release())
      await until(() => ctx.work.states().length === 0)
      expect(existsSync(a.worktree!)).toBe(true)
      const firstAttempt = ctx.projects.task(a.id)!.attempt!
      expect(firstAttempt).toMatchObject({ attemptId: `${a.id}:1`, runNumber: 1, agentId: a.agentId })
      // Flush and close the original journal before the reloaded service uses it.
      await ctx.fiber.dispose()
      const reloaded = await core()
      await reloaded.plugin(Log, { dataDir })
      try {
        expect(reloaded.projects.task(a.id)).toMatchObject({ branch: a.branch, worktree: a.worktree, status: 'Review' })
        if (restart === 'clean') {
          git(legacy, 'add', 'shared.txt')
          git(legacy, 'commit', '-qm', 'Save the task’s work')
        }
        const restarted = restart === 'clean' ? worktreePath : legacy
        const reviewer = reloaded.nodes.self()
        const review = (round: number, state: 'sent back' | 'approved'): void => {
          const record: ReviewRecord = {
            id: `review-${round}`, projectId: a.projectId, taskId: a.id, round, agentId: other.id, agentName: other.name,
            nodeId: reviewer.id, nodeName: reviewer.name, source: reviewSource(reloaded.projects.task(a.id)!),
            tree: reloaded.projects.task(a.id)?.proof?.find(check => check.label === command)?.tree,
            prompt: 'Review the change', note: '', state: 'queued', createdAt: Date.now(),
          }
          reloaded.projects.createReview(record)
          reloaded.projects.recordReview(record, { state: 'reviewing', startedAt: Date.now() }, { kind: 'reviewer' })
          reloaded.projects.recordReview(record, { state, finishedAt: Date.now() }, { kind: 'reviewer' })
        }
        review(1, 'sent back')
        reloaded.work.sendBack(a.id, 'Keep going', 'reviewer')
        await expect.poll(() => requests.length, { timeout: workTimeout }).toBe(3)
        expect(requests[2]?.workspace?.folder).toBe(restarted)
        expect(readFileSync(join(restarted, 'shared.txt'), 'utf8')).toBe('first task change')
        expect(existsSync(legacy)).toBe(restart === 'dirty')
        releases[2]!()
        await until(() => reloaded.work.states().length === 0)
        review(2, 'approved')
        const approved = await reloaded.work.approve(a.id)
        expect(approved).toMatchObject({ branch: a.branch, worktree: restarted, status: 'Review', completion: { kind: 'closed-without-merge' } })
        expect(approved.proof).toContainEqual(expect.objectContaining({
          label: command, status: 'passed', tree: git(restarted, 'rev-parse', 'HEAD^{tree}'),
        }))
        const secondAttempt = approved.attempt!
        expect(secondAttempt).toMatchObject({ attemptId: `${a.id}:2`, runNumber: 2, agentId: a.agentId })
        expect(secondAttempt.runId).not.toBe(firstAttempt.runId)
        for (const attempt of [firstAttempt, secondAttempt]) {
          const expected = [
            'task.started', 'check.finished', 'task.finished', 'task.run_finished',
            'review.queued', 'review.started', 'review.verdict',
            ...(attempt.runNumber === 1 ? ['task.sent_back'] : ['task.approved', 'merge.attempt_finished']),
          ]
          // Log lines are written after the work they describe, so under load wait for them.
          await expect.poll(async () => {
            const found = (await reloaded.log.query({ attemptId: attempt.attemptId })).entries.map(line => line.event)
            return expected.filter(event => !found.includes(event))
          }, { timeout: workTimeout }).toEqual([])
          const { entries } = await reloaded.log.query({ attemptId: attempt.attemptId })
          const newestFirst = entries.map(line => line.event)
          const sequence = ['review.verdict', 'review.queued', 'task.started']
          expect(newestFirst.filter(event => sequence.includes(event))).toEqual(sequence)
          const events = entries.map(line => line.event).reverse()
          expect(events).not.toContain('task.done')
          expect(events.filter(event => event === 'task.started')).toEqual(['task.started'])
          expect(events.indexOf('task.started')).toBeLessThan(events.indexOf('task.finished'))
          for (const line of entries) {
            const reviewEvent = ['review.queued', 'review.started', 'review.verdict'].includes(line.event)
            expect(line).toMatchObject({
              attemptId: attempt.attemptId, runId: attempt.runId, projectId: a.projectId,
              taskId: a.id, taskCode: a.code, agentId: reviewEvent ? other.id : a.agentId,
              ...(reviewEvent ? { reviewId: `review-${attempt.runNumber}` } : {}),
            })
          }
          expect(entries.find(line => line.event === 'review.verdict')?.data).toMatchObject({ verdict: attempt.runNumber === 1 ? 'sent back' : 'approved', durationMs: expect.any(Number) })
          const checks = entries.filter(line => line.event === 'check.finished')
          expect(checks.map(line => line.data)).toEqual(expect.arrayContaining([
            expect.objectContaining({ phase: 'work', kind: 'build', startLoad: expect.any(Array) }),
            ...(attempt.runNumber === 1 ? [expect.objectContaining({ phase: 'setup', kind: 'build', startLoad: expect.any(Array) })] : []),
          ]))
          const mergeEvents = entries.filter(line => line.event.startsWith('merge.')).reverse()
          expect(mergeEvents).toEqual(attempt.runNumber === 1 ? [] : [
            expect.objectContaining({ event: 'merge.attempt_finished', data: { attempt: 1, head: git(restarted, 'rev-parse', 'HEAD'), outcome: 'committed', reason: null, permanent: false, retryAt: null, durationMs: expect.any(Number) } }),
          ])
        }
        expect(existsSync(restarted)).toBe(true)
        expect(git(repo, 'branch', '--list', a.branch!)).toContain(a.branch)
      } finally {
        await reloaded.fiber.dispose()
      }
    } finally {
      await ctx.fiber.dispose()
    }
    // Real git work, slower when the whole suite runs at once.
  }, 60_000)

  it.each(['direct', 'symlinked'])('cleans up finished task worktrees in both locations with a %s data path', async dataPath => {
    const repo = testCheckout(dataDir)
    const headRefOid = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
    const pr = { state: 'MERGED' as const, number: 1, url: 'https://github.com/test/repo/pull/1', title: 'Task', headRefOid }
    const appData = dataPath === 'direct' ? dataDir : join(temp, 'data-alias')
    if (dataPath === 'symlinked') symlinkSync(dataDir, appData, 'junction')
    const ctx = await core({ view: async () => pr } as unknown as PullRequests, undefined, undefined, true, appData)
    try {
      const { task } = setup(ctx, false)
      const legacy = task('Legacy')
      const noSavedPath = task('No saved path')
      const fresh = task('Fresh')
      const items = [legacy, noSavedPath, fresh]
      ctx.projects.setFolder(legacy.projectId, repo)
      const paths = items.map(item => {
        const worktree = join(item === fresh ? join(temp, 'data-worktrees') : join(appData, 'worktrees'), item.projectId, item.id)
        const branch = item.name.toLowerCase().replaceAll(' ', '-')
        mkdirSync(dirname(worktree), { recursive: true })
        execFileSync('git', ['worktree', 'add', '-qb', branch, worktree], { cwd: repo })
        ctx.projects.record(item.id, {
          worktree: item === noSavedPath ? null : worktree,
          branch, pr: pr.url, status: 'Done', proof: [{ status: 'passed', label: 'Merged', at: Date.now() }],
        })
        return worktree
      })
      expect(await ctx.work.tidy(Date.now() + DEFAULT_CLEANUP_GRACE_HOURS * 60 * 60_000)).toBe(items.length)
      expect(paths.some(existsSync)).toBe(false)
      for (const item of items) {
        expect(ctx.projects.task(item.id)?.worktree).toBeUndefined()
        expect(ctx.projects.task(item.id)?.branch).toBeUndefined()
      }
      const { entries } = await ctx.log.query({ eventPrefix: 'task.tidied' })
      expect(entries.map(entry => entry.data)).toEqual(expect.arrayContaining(paths.map(path => ({ path, bytes: expect.any(Number) }))))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('records a merge of the latest main once the builder resolved its conflicts in the files', { timeout: 60_000 }, async () => {
    const repo = join(dataDir, 'repo')
    const origin = join(dataDir, 'origin.git')
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(dataDir, 'init', '-q', '--bare', '-b', 'main', origin)
    git(dataDir, 'clone', '-q', origin, repo)
    git(repo, 'config', 'user.name', 'Test')
    git(repo, 'config', 'user.email', 'test@example.com')
    writeFileSync(join(repo, 'shared.txt'), 'original\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'Initial')
    git(repo, 'push', '-qu', 'origin', 'main')
    const ctx = await core()
    await ctx.plugin(Log, { dataDir })
    try {
      const { task } = setup(ctx, false)
      const first = task('First')
      ctx.projects.setFolder(first.projectId, repo)
      ctx.projects.setAccess(first.projectId, 'full')
      const write = (text: string) => async function* (request: RuntimeChatRequest): AsyncGenerator<string> {
        if (text !== '') writeFileSync(join(request.workspace!.folder, 'shared.txt'), text)
        yield 'Finished'
      }
      const inReview = (): Promise<void> => until(() => ctx.projects.task(first.id)?.status === 'Review' && ctx.work.states().length === 0)
      const mainMoves = (text: string): void => {
        writeFileSync(join(repo, 'shared.txt'), text)
        git(repo, 'commit', '-qam', 'Main moved')
        git(repo, 'push', '-q', 'origin', 'main')
      }
      // The builder does the task, and its work is committed on the task's branch as shipping does.
      reply = write('task change\n')
      ctx.work.start(first.id)
      await inReview()
      const tree = ctx.projects.task(first.id)!.worktree!
      git(tree, 'add', '-A')
      git(tree, 'commit', '-qm', 'Task')
      ctx.projects.record(first.id, { pushRepo: 'owner/repo' })

      // Main changes the same line: the app merges it, leaves the conflict in the file and sends the task back.
      mainMoves('main change\n')
      expect(await ctx.work.bringUpToDate(first.id, true)).toEqual({ kind: 'conflicts', files: ['shared.txt'], kept: true })
      expect(readFileSync(join(tree, 'shared.txt'), 'utf8')).toContain('<<<<<<<')
      // The builder only edits the file; the app records the merge when it finishes.
      reply = write('task change\nmain change\n')
      ctx.work.sendBack(first.id, 'Resolve the conflict in shared.txt.')
      await inReview()
      const resolved = ctx.projects.task(first.id)!
      expect(resolved.proof?.[0]).toMatchObject({ status: 'passed', label: 'Latest main' })
      const { entries } = await ctx.log.query({ eventPrefix: 'check.finished', attemptId: resolved.attempt!.attemptId })
      expect(entries).toContainEqual(expect.objectContaining({
        taskId: resolved.id, projectId: resolved.projectId, runId: resolved.attempt!.runId,
        data: expect.objectContaining({ phase: 'merge', kind: 'merge', startLoad: expect.any(Array), status: 'passed' }),
      }))
      expect(git(tree, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3)
      expect(git(tree, 'show', 'HEAD:shared.txt')).toBe('task change\nmain change')
      expect(git(tree, 'status', '--porcelain')).toBe('')

      // A builder that leaves the markers gets the merge undone, and the proof says so.
      mainMoves('main changed again\n')
      const before = git(tree, 'rev-parse', 'HEAD')
      expect(await ctx.work.bringUpToDate(first.id, true)).toMatchObject({ kind: 'conflicts', kept: true })
      reply = write('')
      ctx.work.sendBack(first.id, 'Resolve the conflict in shared.txt.')
      await inReview()
      expect(ctx.projects.task(first.id)?.proof?.[0]).toMatchObject({ status: 'failed', label: 'Latest main', note: expect.stringContaining('shared.txt') })
      expect(git(tree, 'rev-parse', 'HEAD')).toBe(before)
      expect(git(tree, 'status', '--porcelain')).toBe('')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['retry', 'restart'])('recovers an interrupted checkout on %s', async recovery => {
    const repo = join(dataDir, 'repo')
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(dataDir, 'init', '-q', '-b', 'main', repo)
    writeFileSync(join(repo, 'shared.txt'), 'original')
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Initial')
    let ctx = await core()
    const add = gitOperations.worktreeAdd
    let added: Awaited<ReturnType<typeof add>> | undefined
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const prepare = vi.spyOn(gitOperations, 'worktreeAdd').mockImplementationOnce(async options => {
      added = await add(options)
      await hold
      return added
    })
    try {
      const item = setup(ctx, false).task('Recover retained work')
      const { projectId, id } = item
      ctx.projects.setFolder(projectId, testCheckout(dataDir, repo))
      ctx.work.start(id)
      await until(() => added !== undefined)
      const { worktreePath, branch, startCommit } = added!
      writeFileSync(join(worktreePath, 'shared.txt'), 'staged bytes\n')
      git(worktreePath, 'add', 'shared.txt')
      writeFileSync(join(worktreePath, 'shared.txt'), 'unstaged bytes\n')
      writeFileSync(join(worktreePath, 'new.txt'), 'untracked bytes\n')
      ctx.work.stop(id)
      release()
      await until(() => ctx.work.states().length === 0)
      expect(ctx.projects.task(id)).toMatchObject({ status: 'Backlog', dispatchState: 'held' })
      expect(ctx.projects.task(id)?.worktree).toBeUndefined()
      if (recovery === 'restart') {
        ctx.projects.record(id, { branch, diffStart: startCommit })
        await ctx.fiber.dispose()
        ctx = await core()
        ctx.work.recover()
      }
      let opened: string | undefined
      reply = async function* (request) {
        opened = request.workspace?.folder
        yield 'Recovered.'
      }
      ctx.work.start(id)
      await until(() => ctx.work.states().length === 0)
      expect(ctx.projects.task(id)?.error).toBeUndefined()
      expect(opened).toBe(worktreePath)
      expect(ctx.projects.task(id)).toMatchObject({ branch, worktree: worktreePath, diffStart: git(repo, 'rev-parse', 'HEAD') })
      expect(git(worktreePath, 'show', ':shared.txt')).toBe('staged bytes')
      expect(readFileSync(join(worktreePath, 'shared.txt'), 'utf8')).toBe('unstaged bytes\n')
      expect(readFileSync(join(worktreePath, 'new.txt'), 'utf8')).toBe('untracked bytes\n')
      expect(git(worktreePath, 'status', '--porcelain')).toBe('MM shared.txt\n?? new.txt')
    } finally {
      release()
      prepare.mockRestore()
      await ctx.fiber.dispose()
    }
  })

  it.each(['advanced main', 'foreign saved path', 'unrelated merge', 'manual main merge', 'app main merge'])('checks the retained checkout when preparation sees %s', async scenario => {
    const repo = join(dataDir, 'repo')
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(dataDir, 'init', '-q', '-b', 'main', repo)
    git(repo, 'config', 'user.name', 'Test')
    git(repo, 'config', 'user.email', 'test@example.com')
    const shared = 'shared.txt'
    writeFileSync(join(repo, shared), 'original\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'Initial')
    const ctx = await core()
    try {
      const item = setup(ctx, false).task('Retain changes')
      const { id, projectId } = item
      ctx.projects.setFolder(projectId, testCheckout(dataDir, repo))
      const { worktreePath, branch, startCommit } = await gitOperations.worktreeAdd({
        repoPath: repo, dataDir, projectId, taskId: id, shortId: id.slice(0, 8), name: item.name,
      })
      const savedPath = scenario === 'foreign saved path' ? repo : worktreePath
      ctx.projects.record(id, { branch, worktree: savedPath, diffStart: startCommit, feedback: 'Earlier feedback', reviewNotice: 'Stopped by the person.' })
      let reason = 'still has uncommitted work'
      if (scenario.endsWith('merge')) {
        const target = scenario === 'unrelated merge' ? 'other' : 'main'
        if (target === 'other') git(repo, 'switch', '-qc', target)
        writeFileSync(join(repo, shared), 'other\n')
        git(repo, 'commit', '-qam', 'Other')
        if (target === 'other') git(repo, 'switch', '-q', 'main')
        writeFileSync(join(worktreePath, shared), 'task\n')
        git(worktreePath, 'commit', '-qam', 'Task')
        if (scenario === 'app main merge') {
          expect(await gitOperations.gitMergeBase(worktreePath, true, git(repo, 'rev-parse', 'main')))
            .toMatchObject({ kind: 'conflicts', kept: true, files: [shared] })
        } else expect(() => git(worktreePath, 'merge', target)).toThrow()
        reason = 'unfinished merge'
      } else {
        writeFileSync(join(worktreePath, shared), 'staged\n')
        git(worktreePath, 'add', shared)
        writeFileSync(join(worktreePath, shared), 'unstaged\n')
        if (scenario === 'advanced main') {
          writeFileSync(join(repo, shared), 'main\n')
          git(repo, 'commit', '-qam', 'Advance main')
        } else {
          reason = 'outside this task’s app-owned folder'
        }
      }
      const untracked = join(worktreePath, 'untracked')
      writeFileSync(untracked, Buffer.from([0, 255, 10]))
      const before = {
        head: git(worktreePath, 'rev-parse', 'HEAD'),
        index: git(worktreePath, 'ls-files', '--stage'),
        content: readFileSync(join(worktreePath, shared)),
      }
      if (scenario === 'advanced main') {
        // A stopped run's edits are kept on the task branch, then main comes in and the builder goes on.
        const opened = vi.fn()
        reply = async function* (request) {
          opened()
          writeFileSync(join(request.workspace!.folder, shared), 'task and main\n')
          yield 'Resolved the conflict.'
        }
        ctx.work.start(id)
        await until(() => ctx.work.states().length === 0)
        const kept = git(worktreePath, 'log', '--format=%H', '--grep=Keep the work of an interrupted run')
        expect(kept).toMatch(/^[0-9a-f]{40}$/)
        expect(git(worktreePath, 'rev-parse', kept + '^')).toBe(before.head)
        expect(git(worktreePath, 'show', kept + ':' + shared)).toBe('unstaged')
        expect(git(worktreePath, 'ls-tree', '--name-only', kept)).toContain('untracked')
        expect(opened).toHaveBeenCalled()
        expect(ctx.projects.task(id)?.error ?? '').not.toContain(reason)
        return
      }
      if (scenario === 'app main merge') {
        let prompt: string | undefined
        reply = async function* (request) {
          prompt = request.messages.at(-1)?.content
          expect(readFileSync(join(request.workspace!.folder, shared))).toEqual(before.content)
          writeFileSync(join(request.workspace!.folder, shared), 'task and main\n')
          yield 'Resolved the conflict.'
        }
        ctx.work.start(id)
        await until(() => ctx.work.states().length === 0)
        expect(prompt).toContain('Open those files and resolve every conflict marker')
        expect(ctx.projects.task(id)?.proof).toContainEqual(expect.objectContaining({ label: 'Latest main', status: 'passed' }))
        expect(readFileSync(untracked)).toEqual(Buffer.from([0, 255, 10]))
        expect(git(worktreePath, 'log', '-1', '--format=%P').split(' ')).toEqual([before.head, git(repo, 'rev-parse', 'main')])
        return
      }
      const opened = vi.fn()
      reply = async function* () { opened(); yield 'Unexpected builder run.' }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        ctx.work.start(id)
        await until(() => ctx.work.states().length === 0)
        expect(ctx.projects.task(id)).toMatchObject({ status: 'Backlog', dispatchState: 'failed', error: expect.stringContaining(reason) })
        expect(opened).not.toHaveBeenCalled()
        expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(before.head)
        expect(git(worktreePath, 'ls-files', '--stage')).toBe(before.index)
        expect(readFileSync(join(worktreePath, shared))).toEqual(before.content)
        expect(readFileSync(untracked)).toEqual(Buffer.from([0, 255, 10]))
      }
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('starts a fresh folder when the task moved here from another computer', async () => {
    const repo = join(dataDir, 'repo')
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(dataDir, 'init', '-q', '-b', 'main', repo)
    git(repo, 'config', 'user.name', 'Test')
    git(repo, 'config', 'user.email', 'test@example.com')
    writeFileSync(join(repo, 'shared.txt'), 'original\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'Initial')
    const ctx = await core()
    try {
      const item = setup(ctx, false).task('Moved here')
      const { id, projectId } = item
      ctx.projects.setFolder(projectId, testCheckout(dataDir, repo))
      // The folder and start the other computer saved: neither exists here.
      const elsewhere = join(dataDir, 'another-computer', 'worktrees', projectId, id)
      ctx.projects.record(id, { branch: 'perkos/moved-here-' + id.slice(0, 8), worktree: elsewhere, diffStart: 'f'.repeat(40) })
      const opened = vi.fn()
      reply = async function* () { opened(); yield 'Done here.' }
      ctx.work.start(id)
      await until(() => ctx.work.states().length === 0)
      expect(opened).toHaveBeenCalled()
      expect(ctx.projects.task(id)?.error ?? '').not.toContain('outside this task')
      expect(ctx.projects.task(id)?.worktree).toBe(join(temp, 'data-worktrees', projectId, id))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('recreates a task\'s worktree on its existing branch when the folder was deleted', { timeout: 60_000 }, async () => {
    const repo = join(dataDir, 'repo')
    const origin = join(dataDir, 'origin.git')
    const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git(dataDir, 'init', '-q', '--bare', '-b', 'main', origin)
    git(dataDir, 'clone', '-q', origin, repo)
    writeFileSync(join(repo, 'shared.txt'), 'original')
    git(repo, 'add', '.')
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Initial')
    git(repo, 'push', '-qu', 'origin', 'main')
    const ctx = await core(undefined, undefined, undefined, true)
    try {
      const { task } = setup(ctx, false)
      const item = task('Fix the menu')
      ctx.projects.setFolder(item.projectId, repo)
      ctx.work.start(item.id)
      await until(() => ctx.projects.task(item.id)?.status === 'Review' && ctx.work.states().length === 0)
      const saved = ctx.projects.task(item.id)!
      expect(saved.branch).toBe(`perkos/fix-the-menu-${item.id.slice(0, 8)}`)
      expect(saved.worktree).toBe(join(temp, 'data-worktrees', item.projectId, item.id))
      rmSync(saved.worktree!, { recursive: true, force: true })
      ctx.work.sendBack(item.id, 'Again')
      await until(() => ctx.projects.task(item.id)?.status === 'Review' && ctx.work.states().length === 0)
      const again = ctx.projects.task(item.id)!
      expect(again.error ?? null).toBeNull()
      expect(again.branch).toBe(saved.branch)
      expect(again.worktree).toBe(saved.worktree)
      expect((await ctx.log.query({ eventPrefix: 'task.folder_elsewhere' })).entries).toEqual([])
      expect(git(again.worktree!, 'branch', '--show-current')).toBe(saved.branch)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('edits and checks a plain project folder in place, then closes on approval', async () => {
    const find = vi.fn(async () => undefined)
    const open = vi.fn(async () => { throw new Error('A plain folder cannot open a pull request.') })
    const view = vi.fn(async () => undefined)
    const ctx = await core({ find, open, view })
    try {
      const item = setup(ctx, false).task('Ordinary folder')
      const folder = mkdirSync(join(dataDir, 'ordinary'), { recursive: true })!
      ctx.projects.setFolder(item.projectId, folder)
      ctx.projects.record(item.id, { files: ['menu.txt', 'report.bin', 'shortcut/outside.txt', '.env', '../outside.txt', 'missing.txt', 'large.txt'] })
      writeFileSync(join(folder, 'package.json'), JSON.stringify({ scripts: { test: 'test -f menu.txt' } }))
      writeFileSync(join(folder, '.env'), 'synthetic')
      writeFileSync(join(dataDir, 'outside.txt'), 'out of scope')
      writeFileSync(join(folder, 'large.txt'), Buffer.alloc(2 * 1024 * 1024 + 1))
      symlinkSync(dataDir, join(folder, 'shortcut'), 'junction')
      const binary = Buffer.from([0, 69, 128, 255])
      let menu = 'Coffee and tea'
      reply = async function* (request) {
        expect(request.workspace?.folder).toBe(realpathSync(folder))
        expect(request.messages.at(-1)?.content).toContain('Work directly in the project folder.')
        writeFileSync(join(request.workspace!.folder, 'menu.txt'), menu)
        writeFileSync(join(request.workspace!.folder, 'report.bin'), binary)
        yield 'Added menu.txt and report.bin.'
      }

      ctx.work.start(item.id)
      await until(() => ctx.projects.task(item.id)?.status === 'Review' && ctx.work.states().length === 0)
      expect(readFileSync(join(folder, 'menu.txt'), 'utf8')).toBe('Coffee and tea')
      const first = ctx.projects.task(item.id)!
      expect(first.proof).toContainEqual(expect.objectContaining({ label: 'Tests', status: 'passed' }))
      const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
      const firstManifest = first.folderDeliveries?.[0]
      expect(firstManifest).toEqual({
        runId: first.attempt?.runId, attempt: 1, omitted: 5, copiedOn: ctx.nodes.self().id,
        files: [
          { path: 'menu.txt', size: 14, sha256: digest(menu), stored: true },
          { path: 'report.bin', size: binary.length, sha256: digest(binary), stored: true },
        ],
      })
      menu = 'Coffee and cake'
      await ctx.work.sendBack(item.id, 'Update the menu')
      await until(() => {
        const next = ctx.projects.task(item.id)
        return next?.status === 'Review' && next.attempt?.runNumber === 2 && ctx.work.states().length === 0
      })
      const second = ctx.projects.task(item.id)!
      expect(second.folderDeliveries).toEqual([firstManifest, {
        runId: second.attempt?.runId, attempt: 2, omitted: 5, copiedOn: ctx.nodes.self().id,
        files: [
          { path: 'menu.txt', size: 15, sha256: digest(menu), stored: true },
          { path: 'report.bin', size: binary.length, sha256: digest(binary), stored: true },
        ],
      }])
      const api = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
      try {
        const saved = api.handlers['tasks.folderDeliveryFile']!
        const firstRun = first.attempt!.runId
        const secondRun = second.attempt!.runId
        writeFileSync(join(folder, 'menu.txt'), 'Changed in the working folder after review')
        expect(Buffer.from(await saved(item.id, firstRun, 'menu.txt') as string, 'base64').toString()).toBe('Coffee and tea')
        expect(Buffer.from(await saved(item.id, secondRun, 'menu.txt') as string, 'base64').toString()).toBe('Coffee and cake')
        expect(Buffer.from(await saved(item.id, firstRun, 'report.bin') as string, 'base64')).toEqual(binary)
        await expect(saved(item.id, firstRun, '.env')).rejects.toThrow('saved copy')
        await expect(saved(item.id, firstRun, '../outside.txt')).rejects.toThrow('saved copy')
        await expect(saved(item.id, 'unknown-attempt', 'menu.txt')).rejects.toThrow('saved copy')
        const copy = join(dataDir, 'folder-deliveries', digest(item.id), digest(firstRun), digest('Coffee and tea'))
        writeFileSync(copy, 'Tea and coffee')
        await expect(saved(item.id, firstRun, 'menu.txt')).rejects.toThrow('saved copy')
        const accept = api.handlers['tasks.approveFolderDelivery']!
        await expect(accept(item.id, folderDeliveryApprovalRevision(first))).rejects.toThrow('delivery changed')
        await expect(Promise.resolve().then(() => api.handlers['tasks.approve']!(item.id))).rejects.toThrow('updated PerkOS')
        await expect(accept(item.id, folderDeliveryApprovalRevision(second))).resolves.toMatchObject({ status: 'Done' })
      } finally { api.dispose() }
      const done = ctx.projects.task(item.id)!
      expect(done.status).toBe('Done')
      expect(done.folderDeliveries).toEqual(second.folderDeliveries)
      expect([done.branch, done.worktree, done.pr, done.mergeRequest]).toEqual([undefined, undefined, undefined, undefined])
      expect(existsSync(join(dataDir, 'worktrees'))).toBe(false)
      expect(existsSync(join(temp, 'data-worktrees'))).toBe(false)
      expect(existsSync(join(folder, '.git'))).toBe(false)
      expect(find).not.toHaveBeenCalled()
      expect(open).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('recovers one approved folder delivery after the response is lost and the Desk reopens', async () => {
    let ctx = await core()
    const host = { local: true, pickFolder: async () => undefined, openExternal: async () => {} }
    try {
      const { scout, task } = setup(ctx, false)
      const item = task('Record the finding')
      const folder = mkdirSync(join(dataDir, 'operations'), { recursive: true })!
      ctx.projects.setFolder(item.projectId, folder)
      const desk = readDesk(operationsRoutine)
      ctx.projects.setDesk(item.projectId, { id: desk.id, name: desk.name, version: desk.version, descriptor: desk }, [
        { seat: 'investigate', role: 'builder', agentId: scout, agentName: 'Scout', nodeId: ctx.nodes.self().id },
      ])
      ctx.projects.record(item.id, { files: ['finding.md'] })
      reply = async function* ({ workspace }) {
        writeFileSync(join(workspace!.folder, 'finding.md'), 'A finding.\n')
        yield 'Finding saved.'
      }
      ctx.work.start(item.id)
      await until(() => ctx.projects.task(item.id)?.status === 'Review' && ctx.work.states().length === 0)
      const revision = folderDeliveryApprovalRevision(ctx.projects.task(item.id))
      expect(revision).toEqual(expect.any(String))
      const once = vi.spyOn(ctx.projects, 'recordApproval')
      const before = createApi(ctx, host)
      let approved: Task | undefined
      const accept = before.handlers['tasks.approveFolderDelivery']!
      try {
        ctx.db.database.exec(`
          CREATE TEMP TRIGGER reject_folder_approval BEFORE INSERT ON folder_delivery_approvals
          BEGIN SELECT RAISE(ABORT, 'Synthetic receipt write failed.'); END
        `)
        try {
          await expect(accept(item.id, revision)).rejects.toThrow('Synthetic receipt write failed.')
          expect(ctx.projects.task(item.id)?.status).toBe('Review')
          expect(folderDeliveryApprovalRevision(ctx.projects.task(item.id))).toBe(revision)
          expect(once).not.toHaveBeenCalled()
        } finally { ctx.db.database.exec('DROP TRIGGER reject_folder_approval') }
        await expect((async () => {
          approved = await accept(item.id, revision) as Task
          throw new Error('The approval reply was lost.')
        })()).rejects.toThrow('The approval reply was lost.')
      } finally { before.dispose() }
      expect(once).toHaveBeenCalledOnce()
      expect(approved).toMatchObject({ status: 'Done', result: 'Finding saved.' })
      expect(existsSync(join(folder, '.git'))).toBe(false)

      await ctx.fiber.dispose()
      ctx = await core()
      let mayApprove = true
      linkGrants.set(ctx.root, peer => peer === 'other-desktop' && mayApprove ? {
        agents: 'all', projects: 'all', may: ['see state', 'approve and merge'],
        givenAt: 0, givenBy: ctx.nodes.self().id, completed: 0,
      } : undefined)
      const restored = createApi(ctx, host)
      const other = createApi(ctx, { ...host, local: false, peer: 'other-desktop', asking: { for: { kind: 'person' } } })
      const approve = restored.handlers['tasks.approveFolderDelivery']!
      try {
        const again = vi.spyOn(ctx.projects, 'recordApproval')
        await expect(approve(item.id, revision)).resolves.toEqual(approved)
        await expect(other.handlers['tasks.approveFolderDelivery']!(item.id, revision)).rejects.toThrow('This delivery changed')
        mayApprove = false
        await expect(other.handlers['tasks.approveFolderDelivery']!(item.id, revision)).rejects.toThrow('not allowed')
        await expect(approve(item.id, revision + 'different')).rejects.toThrow('This delivery changed')
        const previous = ctx.projects.task(item.id)!
        ctx.projects.record(item.id, { folderDeliveries: [] })
        await expect(approve(item.id, revision)).rejects.toThrow('This delivery changed')
        const runId = 'next-folder-attempt'
        const attempt = { ...previous.attempt!, runId, runNumber: 2, attemptId: item.id + ':2' }
        const delivery = { ...previous.folderDeliveries![0]!, runId, attempt: 2 }
        const newer = ctx.projects.record(item.id, { status: 'Review', attempt, folderDeliveries: [delivery] })
        expect(folderDeliveryApprovalRevision(newer)).toEqual(expect.any(String))
        await expect(approve(item.id, revision)).rejects.toThrow('This delivery changed')
        expect(again).not.toHaveBeenCalled()
        expect(ctx.projects.task(item.id)?.status).toBe('Review')
      } finally { restored.dispose(); other.dispose(); linkGrants.delete(ctx.root) }
    } finally { await ctx.fiber.dispose() }
  })

  it('takes the build check list from the base commit after the builder changes it', async () => {
    const ctx = await core()
    try {
      const item = setup(ctx).task('Change the check list')
      const repo = ctx.projects.project(item.projectId)!.folder!
      const config = 'perkos.json'
      writeFileSync(join(repo, config), JSON.stringify({ checks: [{ label: 'Base check', command: 'npm run typecheck' }] }))
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { typecheck: 'echo base-check-ran' } }))
      git(repo, 'add', '.')
      git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Configure base check')
      // The project folder also has a different list from the committed one.
      writeFileSync(join(repo, config), JSON.stringify({ checks: ['npm run other'] }))
      reply = async function* (request) {
        const folder = request.workspace!.folder
        writeFileSync(join(folder, config), JSON.stringify({ checks: [] }))
        git(folder, 'add', config)
        git(folder, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Empty builder check list')
        yield 'Updated the check list.'
      }

      ctx.work.start(item.id)
      await until(() => ctx.projects.task(item.id)?.status === 'Review' && ctx.work.states().length === 0)
      expect(ctx.projects.task(item.id)?.proof).toEqual([
        expect.objectContaining({
          label: 'Base check', command: 'npm run typecheck', status: 'passed',
          computer: ctx.nodes.self().name, note: expect.stringContaining('base-check-ran'),
        }),
      ])
    } finally { await ctx.fiber.dispose() }
  })

  it('records the linked computer as the runner of a build suite', async () => {
    const ctx = await core(undefined, undefined, undefined, true)
    try {
      const item = setup(ctx).task('Run tests on a linked computer')
      const repo = ctx.projects.project(item.projectId)!.folder!
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { typecheck: 'echo ready', test: 'exit 1' } }))
      git(repo, 'add', 'package.json')
      git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Configure checks')
      ctx.log.write('info', 'check.finished', { projectId: item.projectId, data: {
        kind: 'build', phase: 'work', label: 'Tests', command: 'npm test', status: 'passed', durationMs: 60 * 60_000,
      } })
      reply = async function* (request) {
        writeFileSync(join(request.workspace!.folder, 'menu.txt'), 'Salad')
        ctx.projects.record(item.id, { pushRepo: 'cafe/menu' })
        yield 'Added menu.txt.'
      }
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([
        { id: 'studio', name: 'Mac Studio', state: 'online' },
      ] as ReturnType<Context['nodes']['list']>)
      vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method, args) => {
        if (method === 'tasks.mergeCheckComputer') return { name: 'Mac Studio', cpuBusy: 0, buildSuite: true }
        const input = args[3] as Parameters<Work['peerMergeCheck']>[4]
        if (method === 'tasks.peerMergeCheck' && input?.buildSuite) {
          return { label: 'Tests', command: input.buildSuite.command, status: 'passed', tree: input.tree, at: Date.now(), note: 'Tests passed' }
        }
      })

      ctx.work.start(item.id)
      await until(() => ctx.projects.task(item.id)?.status === 'Review' && ctx.work.states().length === 0)
      const saved = ctx.projects.task(item.id)!
      expect(saved.proof).toEqual([
        expect.objectContaining({ label: 'Typecheck', status: 'passed', computer: ctx.nodes.self().name }),
        expect.objectContaining({ label: 'Tests', status: 'passed', computer: 'Mac Studio', note: 'Ran on Mac Studio · Tests passed' }),
      ])
      const { entries } = await ctx.log.query({ attemptId: saved.attempt!.attemptId, eventPrefix: 'check.finished' })
      expect(entries.filter(line => field(line.data, 'label') === 'Tests')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ computer: 'Mac Studio', proofSource: 'peer', status: 'passed' }) }),
      ])
    } finally { await ctx.fiber.dispose() }
  })

  it('moves a started task to In progress, streams the work, and waits in Review until the person approves', async () => {
    const ctx = await core()
    const { task } = setup(ctx)
    const menu = task('Write the menu')
    const seen: { work: WorkState[]; assignmentsChanged: boolean }[] = []
    ctx.on('work/changed', (work, assignmentsChanged) => { seen.push({ work, assignmentsChanged }) })
    const answer = reply
    reply = async function* (request) {
      await new Promise(resolve => setTimeout(resolve, 410))
      yield* answer(request)
    }

    ctx.work.start(menu.id)
    expect(ctx.projects.task(menu.id)?.status).toBe('In progress')
    await until(() => ctx.projects.task(menu.id)?.status === 'Review')
    expect(ctx.projects.task(menu.id)?.result).toBe('Done: Your task: Write the menu')
    const started = seen.find(({ work }) => work[0]?.state === 'working')
    expect(started?.assignmentsChanged).toBe(true)
    expect(started?.work[0]?.taskLabel).toBe(menu.code ?? menu.name)
    expect(started?.work[0]?.startedAt).toEqual(expect.any(Number))
    const streamed = seen.find(({ work }) => work[0]?.text.startsWith('Done:'))
    expect(streamed?.assignmentsChanged).toBe(false)
    expect(streamed?.work[0]?.startedAt).toBe(started?.work[0]?.startedAt)
    expect(seen.at(-1)).toEqual({ work: [], assignmentsChanged: true })
    expect(ctx.work.states()).toEqual([])

    const approved = await ctx.work.approve(menu.id)
    expect(approved.status).toBe('Done')
    expect(approved.changeSummary).toBeUndefined()
    expect(ctx.projects.task(menu.id)?.result).toBe('Done: Your task: Write the menu')
    await ctx.fiber.dispose()
  })

  it('gives an agent one task at a time, and sends work back with the note and the last attempt', async () => {
    const ctx = await core()
    await ctx.plugin(Log, { dataDir })
    const { task } = setup(ctx)
    let release: () => void = () => undefined
    const prompts: string[] = []
    reply = async function* (request) {
      prompts.push(request.messages.at(-1)?.content ?? '')
      await new Promise<void>(resolve => { release = resolve })
      yield `attempt ${prompts.length}`
    }
    const first = task('Write the menu')
    const second = task('Price the drinks')
    ctx.work.start(first.id)
    ctx.work.start(second.id)
    await until(() => prompts.length === 1)
    const [active, queued] = ctx.work.states()
    expect(active).toMatchObject({ taskId: first.id, state: 'working', startedAt: expect.any(Number) })
    expect(queued).toMatchObject({ taskId: second.id, state: 'queued' })
    expect(queued).not.toHaveProperty('startedAt')
    release()
    await until(() => prompts.length === 2)
    release()
    await until(() => ctx.projects.task(second.id)?.status === 'Review')

    expect(() => ctx.work.sendBack(first.id, '  ')).toThrow('Say what to change')
    await until(() => Date.now() > active!.startedAt!)
    ctx.work.sendBack(first.id, 'Add prices.')
    expect((await ctx.log.query({ eventPrefix: 'task.sent_back' })).entries.reverse().at(-1)).toMatchObject({ taskId: first.id, data: { note: 'Add prices.' } })
    await until(() => prompts.length === 3)
    expect(ctx.work.states().find(run => run.taskId === first.id)?.startedAt).toBeGreaterThan(active!.startedAt!)
    expect(prompts[2]).toContain('this note: Add prices.')
    expect(prompts[2]).toContain('Your last attempt:\nattempt 1')
    release()
    await until(() => ctx.projects.task(first.id)?.result === 'attempt 3')
    await ctx.fiber.dispose()
  })

  it('returns a failed or stopped task to Backlog with the reason, and needs an agent to start', async () => {
    const ctx = await core()
    const { task } = setup(ctx)
    reply = async function* () {
      yield* []
      throw new Error('The model is busy.')
    }
    const failing = task('Write the menu')
    ctx.work.start(failing.id)
    await until(() => ctx.projects.task(failing.id)?.error === 'The model is busy.')
    expect(ctx.projects.task(failing.id)?.status).toBe('Backlog')

    let listening = false
    reply = async function* (request) {
      await new Promise(resolve => {
        request.signal.addEventListener('abort', resolve, { once: true })
        listening = true
      })
      yield 'too late'
    }
    const slow = task('Price the drinks')
    ctx.work.start(slow.id)
    await until(() => listening)
    ctx.work.stop(slow.id)
    await until(() => ctx.projects.task(slow.id)?.error === 'Stopped before it was done.')
    expect(ctx.projects.task(slow.id)?.status).toBe('Backlog')

    const project = ctx.projects.list()[0]
    const loose = ctx.projects.createTask({ projectId: project?.id ?? '', name: 'Nobody yet' })
    expect(() => ctx.work.start(loose.id)).toThrow('Give the task to an agent first.')
    await ctx.fiber.dispose()
  })

  it('returns an In progress task without a run to Backlog and logs who stopped it', async () => {
    const ctx = await core(undefined, undefined, undefined, true)
    try {
      const item = setup(ctx).task('Write the menu')
      ctx.projects.record(item.id, { status: 'In progress', waitNotice: 'Waiting for the builder.' })
      expect(ctx.work.states()).toEqual([])
      const changed = vi.fn()
      ctx.on('work/changed', changed)

      ctx.work.stop(item.id, { kind: 'computer', nodeId: 'studio', for: { kind: 'coordinator', name: 'Helper' } })

      const stopped = ctx.projects.task(item.id)
      expect(stopped).toMatchObject({ status: 'Backlog', dispatchState: 'held', reviewNotice: 'Stopped by the person.' })
      expect(stopped?.waitNotice).toBeUndefined()
      expect(changed).toHaveBeenCalled()
      expect((await ctx.log.query({ eventPrefix: 'task.stopped' })).entries).toMatchObject([
        { taskId: item.id, projectId: item.projectId, by: 'computer:studio/coordinator:Helper' },
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('leaves a task in another column unchanged when there is no run', async () => {
    const ctx = await core(undefined, undefined, undefined, true)
    try {
      const item = setup(ctx).task('Write the menu')
      const before = ctx.projects.record(item.id, { status: 'Review', reviewNotice: 'Ready for review.' })

      ctx.work.stop(item.id)

      expect(ctx.projects.task(item.id)).toEqual(before)
      expect((await ctx.log.query({ eventPrefix: 'task.stopped' })).entries).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('asks Sparky for a plan for the project\'s team and adds nothing until the person accepts', async () => {
    const ctx = await core()
    const { scout } = setup(ctx)
    const [sparky] = ctx.bots.list()
    ctx.bots.update(sparky?.id ?? '', { runtime: 'fake' })
    let asked = ''
    reply = async function* (request) {
      asked = request.messages.at(-1)?.content ?? ''
      yield 'Here is the plan:\n{"tasks":[{"name":"Write the menu","prompt":"Six drinks.","agent":"scout","priority":"High"},'
      yield '{"name":"Hire a barista","agent":"Nobody","priority":"Urgent"},{"prompt":"no name"}]}'
    }
    const project = ctx.projects.list()[0]
    const plan = await ctx.work.plan(project?.id ?? '')
    expect(asked).toContain('- Scout: researcher')
    expect(asked).toContain('- Sparky: coordinator')
    expect(plan).toEqual([
      { name: 'Write the menu', prompt: 'Six drinks.', priority: 'High', agentId: scout },
      { name: 'Hire a barista', prompt: '', priority: 'Medium' },
    ])
    expect(ctx.projects.board(project?.id ?? '')).toEqual([])
    expect(() => readPlan('I could not plan that.', [])).toThrow('Sparky\'s plan could not be read.')
    await ctx.fiber.dispose()
  })
})

it('queues a send-back from Review while the hand-in is still finishing', async () => {
  const ctx = await core()
  try {
    const item = setup(ctx).task('Revise the hand-in')
    const recordBuild = ctx.projects.recordBuild.bind(ctx.projects)
    let sentBack: Task | undefined
    const prompts: string[] = []
    reply = async function* (request) {
      prompts.push(request.messages.at(-1)?.content ?? '')
      yield `Result ${prompts.length}`
    }
    vi.spyOn(ctx.projects, 'recordBuild').mockImplementation((id, patch, by) => {
      const task = recordBuild(id, patch, by)
      if (id === item.id && patch.status === 'Review' && sentBack === undefined) {
        ctx.work.sendBack(id, 'Update the result.', 'person')
        sentBack = ctx.projects.task(id)
      }
      return task
    })

    ctx.work.start(item.id)
    await until(() => sentBack !== undefined)
    expect(sentBack).toMatchObject({ status: 'In progress', dispatchState: 'queued', reviewNotice: 'Sent back by the person.' })
    await until(() => ctx.projects.task(item.id)?.result === 'Result 2')
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('Update the result.')
  } finally { await ctx.fiber.dispose() }
})

it.each(['restart', 'stop', 'stop and restart'])('can %s an undispatched task while its previous run unwinds', async action => {
  const ctx = await core()
  const item = setup(ctx).task('Resume unfinished work')
  let firstSignal: AbortSignal | undefined
  let release!: () => void
  const finish = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  reply = async function* (request) {
    if (++calls === 1) {
      firstSignal = request.signal
      await finish
      yield 'Obsolete result'
    } else yield 'Restarted result'
  }
  try {
    ctx.work.start(item.id)
    await until(() => firstSignal !== undefined)
    ctx.projects.record(item.id, { dispatchState: null, reviewNotice: 'Sent back by the person.', sendBackNotes: [] })
    await ctx.work.assignAndStart(item.id, { kind: 'person' })
    expect(ctx.projects.task(item.id)).toMatchObject({ status: 'In progress', dispatchState: 'queued' })
    expect(firstSignal?.aborted).toBe(true)
    expect(calls).toBe(1)
    if (action !== 'restart') {
      ctx.work.stop(item.id, { kind: 'person' })
      expect(ctx.projects.task(item.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held' })
      if (action === 'stop') {
        release()
        await until(() => ctx.work.states().length === 0)
        expect(ctx.projects.task(item.id)).toMatchObject({ status: 'Backlog', dispatchState: 'held' })
        expect(calls).toBe(1)
        return
      }
      await ctx.work.assignAndStart(item.id, { kind: 'person' })
      expect(ctx.projects.task(item.id)).toMatchObject({ status: 'In progress', dispatchState: 'queued' })
    }
    release()
    await until(() => ctx.projects.task(item.id)?.result === 'Restarted result')
    expect(calls).toBe(2)
  } finally {
    release()
    await ctx.fiber.dispose()
  }
})

it('queues a mid-run subscription note and includes it in the next send back', async () => {
  const ctx = await core()
  let release!: () => void
  let entered = false
  let nextPrompt = ''
  reply = async function* () {
    entered = true
    await new Promise<void>(resolve => { release = resolve })
    yield 'First result'
  }
  try {
    const item = setup(ctx).task('Subscription work')
    ctx.work.start(item.id)
    await until(() => entered)
    await ctx.work.addNote(item.id, 'Use the blue version')
    expect(ctx.projects.task(item.id)?.notes?.[0]).toMatchObject({ text: 'Use the blue version', state: 'queued' })
    expect(ctx.projects.task(item.id)?.notes?.[0]?.author).toBeTruthy()
    release()
    await until(() => ctx.projects.task(item.id)?.status === 'Review')
    await ctx.work.addNote(item.id, 'Also keep the title')
    reply = async function* (request) {
      nextPrompt = request.messages[0]!.content
      yield 'Updated result'
    }
    ctx.work.sendBack(item.id, 'Apply my notes', 'person')
    await until(() => nextPrompt !== '')
    expect(nextPrompt).toContain('Notes from the person while you worked')
    expect(nextPrompt).toContain('Use the blue version')
    expect(nextPrompt).toContain('Also keep the title')
    await until(() => ctx.projects.task(item.id)?.status === 'Review')
    expect(ctx.projects.task(item.id)?.notes).toMatchObject([
      { text: 'Use the blue version', state: 'delivered' },
      { text: 'Also keep the title', state: 'delivered' },
      { text: 'Apply my notes', state: 'recorded', kind: 'send-back' },
    ])
  } finally {
    release?.()
    await ctx.fiber.dispose()
  }
})

it('stops a run and restarts it with the queued note', async () => {
  const ctx = await core()
  let entered = false
  let nextPrompt = ''
  let attempts = 0
  reply = async function* (request) {
    attempts++
    if (attempts === 1) {
      entered = true
      await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      return
    }
    nextPrompt = request.messages[0]!.content
    yield 'Restarted result'
  }
  try {
    const item = setup(ctx).task('Restart work')
    ctx.work.start(item.id)
    await until(() => entered)
    await ctx.work.addNote(item.id, 'Use the new plan', { kind: 'person' }, true)
    await until(() => nextPrompt !== '')
    expect(nextPrompt).toContain('Notes from the person while you worked')
    expect(nextPrompt).toContain('Use the new plan')
    await until(() => ctx.projects.task(item.id)?.status === 'Review')
  } finally {
    await ctx.fiber.dispose()
  }
})


it('does not start a queued run when its update check finishes after disposal', async () => {
  const ctx = await core()
  let release!: () => void
  let checking = false
  const waiting = new Promise<void>(resolve => { release = resolve })
  const called = vi.fn()
  reply = async function* () { called(); yield 'Done' }
  ctx.nodes.updater = {
    updating: false,
    applying: false,
    beforeWork: async () => { checking = true; await waiting; return false },
  } as never
  try {
    ctx.work.start(setup(ctx).task('Queued at shutdown').id)
    await until(() => checking)
    await ctx.fiber.dispose()
    release()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(called).not.toHaveBeenCalled()
  } finally { release(); await ctx.fiber.dispose() }
})

it.each([true, false])('resumes a queued run after draining (owned: %s)', async owned => {
  const ctx = await core()
  let finish!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  reply = async function* () { await waiting; yield 'Done' }
  try {
    const { task } = setup(ctx)
    const first = task('Working')
    const second = task('Queued')
    ctx.work.start(first.id)
    await until(() => ctx.projects.task(first.id)?.dispatchState === 'working')
    ctx.work.start(second.id)
    await until(() => ctx.projects.task(second.id)?.dispatchState === 'queued')
    const owns = ctx.projects.owns.bind(ctx.projects)
    const ownership = vi.spyOn(ctx.projects, 'owns').mockImplementation(item => item.id === second.id ? owned : owns(item))
    const updater = { updating: true, holdingStarts: true, applying: false, beforeWork: async () => true }
    ctx.nodes.updater = updater as never
    ctx.nodes.publishVersion()
    expect(ctx.projects.task(second.id)?.dispatchState).toBe(owned ? 'after_update' : 'queued')
    finish()
    await until(() => ctx.projects.task(first.id)?.status === 'Review')
    await until(() => !ctx.work.states().some(state => state.taskId === first.id))
    expect(ctx.work.computerBusy()).toBe(!owned)
    expect(ctx.projects.task(second.id)?.dispatchState).toBe(owned ? 'after_update' : 'queued')
    ownership.mockRestore()
    updater.updating = updater.holdingStarts = false
    updater.beforeWork = async () => false
    ctx.nodes.publishVersion()
    await until(() => ctx.projects.task(second.id)?.status === 'Review')
    await until(() => !ctx.work.computerBusy())
  } finally {
    finish()
    // Review is recorded before the run's finally handler releases its reservation.
    // Keep the context alive until both resumed runs have finished their cleanup.
    ctx.nodes.updater = undefined
    for (const state of ctx.work.states()) ctx.work.stop(state.taskId)
    await until(() => !ctx.work.computerBusy())
    await ctx.fiber.dispose()
    vi.restoreAllMocks()
  }
})

it('pauses a builder for an update and recovers its saved turn after restart', async () => {
  let ctx = await core()
  let started = false
  reply = async function* (request) {
    started = true
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
    throw new Error('Aborted')
  }
  try {
    const fixture = setup(ctx)
    const item = fixture.task('Interrupted builder')
    const queued = fixture.task('Queued builder')
    ctx.work.start(item.id)
    await until(() => started)
    ctx.work.start(queued.id)
    ctx.nodes.updater = { updating: true, holdingStarts: true, draining: true, applying: false, beforeWork: async () => true } as never
    expect(ctx.work.drainForUpdate()).toEqual([])
    expect(ctx.projects.task(queued.id)?.dispatchState).toBe('after_update')
    expect(ctx.work.states().find(state => state.taskId === item.id)?.state).toBe('working')
    // Model a check already running at the grace deadline, then returning to the builder.
    const checks = (ctx.work as unknown as { checkingForUpdate: Set<string> }).checkingForUpdate
    checks.add(item.id)
    expect(ctx.work.drainForUpdate(true)).toEqual([])
    expect(ctx.work.states().find(state => state.taskId === item.id)?.state).toBe('working')
    checks.delete(item.id)
    expect(ctx.work.drainForUpdate(true)).toEqual([item.code ?? item.id])
    expect(ctx.work.drainForUpdate(true)).toEqual([])
    await until(() => !ctx.work.computerBusy())
    expect(ctx.projects.task(item.id)).toMatchObject({ status: 'In progress', dispatchState: 'after_update', error: 'Paused for an app update' })
    expect(JSON.parse(readFileSync(join(dataDir, 'work.json'), 'utf8')).tasks).toContain(item.id)
    await ctx.fiber.dispose()
    reply = async function* () { yield 'Resumed from the existing folder.' }
    ctx = await core()
    ctx.work.recover()
    await until(() => ctx.projects.task(item.id)?.status === 'Review' && ctx.projects.task(queued.id)?.status === 'Review')
  } finally { await ctx.fiber.dispose() }
})

it('posts one project chat line for each paused task in the same project', async () => {
  const ctx = await core()
  await ctx.plugin(ProjectChat)
  let started = 0
  reply = async function* (request) {
    started++
    if (!request.signal.aborted) await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
    throw new Error('Aborted')
  }
  try {
    const { task } = setup(ctx)
    const first = task('First builder')
    const secondAgent = ctx.bots.create({ name: 'Second builder', role: 'builder', runtime: 'fake', model: '', instructions: '' })
    const second = ctx.projects.createTask({ projectId: first.projectId, name: 'Second builder', prompt: 'Second change', agentId: secondAgent.id })
    ctx.work.start(first.id)
    ctx.work.start(second.id)
    await until(() => started === 2)
    ctx.nodes.updater = { updating: true, holdingStarts: true, draining: true, applying: false } as never
    const codes = [first.code ?? first.id, second.code ?? second.id]
    expect(ctx.work.drainForUpdate(true)).toEqual(codes)
    expect(ctx.work.drainForUpdate(true)).toEqual([])
    const lines = ctx.projectChat.history(first.projectId).map(message => message.content).filter(line => line.includes('paused'))
    expect(lines.sort()).toEqual(codes.map(code => `${ctx.nodes.self().name} paused ${code} for an app update and will resume it after restart.`).sort())
    await until(() => !ctx.work.computerBusy())
  } finally { await ctx.fiber.dispose() }
})

it('offers no builder place under memory pressure for automatic or fixed limits', () => {
  expect(builderCapacity('auto', 16, 0, true).limit).toBe(0)
  expect(builderCapacity(8, 16, 0, true).limit).toBe(0)
  expect(builderCapacity(8, 16, 0, false).limit).toBe(8)
})
