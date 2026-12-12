import { BUILD_STOP_CHANGED, STOP_EXACT_BUILD, buildStopRevision } from '../src/shared/build-stop'
import { COMMENT_ON_REVIEW, reviewCommentRevision } from '../src/shared/review-comments'
import { legacyComputer } from './link-fixture'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { type ApiHost, createApi, type Handler } from '../src/main/api'
import type { Coordinator as CoordinatorClient } from '../src/coordinator/client'
import { callTool } from '../src/coordinator/tools'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { Repair } from '../src/main/core/repair'
import { Roster } from '../src/main/core/roster'
import { Health } from '../src/main/core/health'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { RemoteAccess } from '../src/main/remote'
import { checkJournal, runChecks, storeProofImage } from '../src/main/core/proof'
import { CheckCache } from '../src/main/core/check-cache'
import { reviewedTree } from '../src/main/core/reviewer-merge'
import { taskJournal } from '../src/main/core/attempt-journal'
import { captureDeliveryFiles } from '../src/main/core/task-files'
import { FOLDER_DELIVERY_FILE, LINK_FOLDER_CRITERION_EVIDENCE } from '../src/shared/folder-delivery'
import { linkGrants } from '../src/main/link-permission'
import { LINK_REVIEW_CRITERION_EVIDENCE, REVIEW_CHECKS, REVIEW_CRITERION_CAPTURE, reviewChecksRevision, type ReviewArtifact } from '../src/shared/review-criterion-evidence'
import { criterionEvidenceRevision, SEND_BACK_REVIEW_ANCHOR, type ReviewFeedbackAnchor } from '../src/shared/review-feedback'
import { REVIEW_AGAIN_CHANGED, REVIEW_AGAIN_CLIENT_UPDATE, REVIEW_AGAIN_EXACT, REVIEW_SEND_BACK_RECEIPT, reviewAgainRevision, reviewDeliveryRevision, SEND_BACK_REVIEW } from '../src/shared/review'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { reviewSource, Work } from '../src/main/core/work'
import { CODEX } from '../src/main/plugins/runtime-subscriptions/vendors'
import { askingOf, initiatorText } from '../src/shared/initiator'
import { LINK_ACTIONS, type LinkPermission, type Task, type TaskDiff } from '../src/shared/contract'
import { projectWithCheckout, sharedData, testCheckout } from './shared-data'
import { freePort } from './free-port'

vi.setConfig({ testTimeout: 30_000, expect: { poll: { timeout: 10_000 } } })

let dataDir: string
let ctx: Context
/** Lets the agent's answer through; a test holds it to stop a task while it works. */
let release: () => void = () => undefined
let hold: Promise<void> | undefined

const fake: BotRuntime = {
  id: 'fake',
  status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    await Promise.race([hold, new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))])
    request.signal.throwIfAborted()
    yield { type: 'text', delta: 'The menu is written.' }
  },
}

const remote = { pickFolder: async () => undefined, openExternal: async () => undefined }
const windowHost: ApiHost = { local: true, ...remote }
const tablet: ApiHost = { local: false, scope: 'act', device: 'Kitchen tablet', ...remote }
const studio: ApiHost = { local: false, peer: 'node-studio', ...remote }

async function call(host: ApiHost, name: string, ...args: unknown[]): Promise<unknown> {
  const handler: Handler | undefined = createApi(ctx, host).handlers[name]
  if (handler === undefined) throw new Error(`No handler ${name}`)
  return await handler(...args)
}

/** Task lifecycle steps as `event by`, optionally including person-wait events. */
const steps = async (task: Task, includePersonWait = false): Promise<string[]> =>
  (await ctx.log.query({ taskCode: task.code, eventPrefix: 'task.' })).entries.reverse()
    .filter(entry => includePersonWait || (entry.event !== 'task.needs_person' && entry.event !== 'task.person_decided'))
    .map(entry => `${entry.event} ${String(entry.by)}`)

const decisions = async (task: Task) =>
  (await ctx.log.query({ taskId: task.id, eventPrefix: 'task.person_decided' })).entries

const inReview = async (task: Task): Promise<void> => {
  await expect.poll(() => ctx.projects.task(task.id)?.status).toBe('Review')
  await expect.poll(() => ctx.work.states().length).toBe(0)
}

async function startRuntime(): Promise<void> {
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { builderSpacingMs: 0, dataDir, github: async () => { throw new Error('Fake GitHub: unexpected call') } })
  ctx.effect(() => ctx.runtimes.add(fake))
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-initiator-'))
  hold = undefined
  await startRuntime()
})

afterEach(async () => {
  release()
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

it('names each kind of initiator in one word', () => {
  expect(initiatorText({ kind: 'person' })).toBe('person:window')
  expect(initiatorText({ kind: 'person', device: 'Kitchen tablet' })).toBe('person:Kitchen tablet')
  expect(initiatorText({ kind: 'computer', nodeId: 'node-studio' })).toBe('computer:node-studio')
  expect(initiatorText({ kind: 'agent', agentId: 'cook' })).toBe('agent:cook')
  expect(initiatorText({ kind: 'reviewer' })).toBe('reviewer')
  expect(initiatorText({ kind: 'sparky' })).toBe('sparky')
})

it.each([
  { catalog: 'gpt-x', configured: '', expected: 'gpt-x', source: 'expected' },
  { catalog: 'gpt-x', configured: 'gpt-y', expected: 'gpt-y', source: 'flag' },
  { catalog: 'gpt-x', configured: '', expected: 'gpt-z', source: 'reported', reported: true },
  { catalog: 'gpt-x', configured: 'gpt-y', expected: 'gpt-z', source: 'reported', reported: true },
  { catalog: '', configured: '', expected: undefined, source: 'default' },
  { catalog: '', configured: '', expected: 'gpt-z', source: 'reported', reported: true, remember: true },
  { runtime: 'ollama', catalog: 'default-tag', configured: 'custom-tag', expected: 'custom-tag', source: 'flag', fail: true },
  { runtime: 'builtin', catalog: 'local-tag', configured: 'stale-tag', expected: 'local-tag', source: 'flag', fail: true },
  { runtime: 'builtin', catalog: '', configured: 'stale-tag', expected: undefined, source: 'default', unavailable: true },
  { catalog: 'gpt-x', configured: 'gpt-y', expected: 'gpt-y', source: 'flag', fail: true },
  { catalog: 'gpt-x', configured: '', expected: 'gpt-x', source: 'expected', fail: true },
  { catalog: 'gpt-x', configured: '', expected: 'gpt-x', source: 'expected', unavailable: true },
])('journals the run identity ($runtime, $source, failure $fail, unavailable $unavailable)', async ({ runtime = 'codex', catalog, configured, expected, source, reported, fail, unavailable, remember }) => {
  const cliVersion = runtime === 'codex' ? '1.2.3' : undefined
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime, model: configured, instructions: '' })
  if (remember) ctx.bots.update(cook.id, { instructions: 'Write a menu.' })
  const agentProfileVersion = remember ? 2 : 1
  const sent = runtime === 'builtin' ? catalog : configured || (runtime === 'codex' ? '' : catalog)
  const backend: BotRuntime = {
    ...fake,
    id: runtime,
    oneModel: runtime === 'builtin',
    status: async () => ({
      ...await fake.status(), id: runtime, subscription: runtime === 'codex', defaultModel: catalog, models: catalog ? [catalog] : [], cliVersion,
      ...(unavailable ? { state: 'unavailable', detail: 'Runtime is unavailable.', local: false } : {}),
    }),
    async *chat(request) {
      expect(request.model).toBe(sent)
      expect(request.cliVersion).toBe(cliVersion)
      if (!remember) ctx.bots.update(cook.id, { model: 'changed-mid-run' })
      if (fail) throw new Error('Runtime exited before output.')
      if (reported) yield* CODEX.read({ type: 'session_config', model: 'gpt-z' }, { streamed: false })
      yield { type: 'text', delta: 'The menu is written.' }
    },
  }
  ctx.effect(() => ctx.runtimes.add(backend))
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe', goal: '' })
  const task = await call(windowHost, 'tasks.create', { projectId: project.id, name: 'Write the menu', agentId: cook.id }) as Task
  await call(windowHost, 'tasks.start', task.id)
  const data = async (event: string) => (await ctx.log.query({ taskCode: task.code, eventPrefix: event })).entries.reverse()[0]?.data
  const reason = unavailable ? 'Runtime is unavailable.' : fail ? 'Runtime exited before output.' : null
  await expect.poll(async () => (await data('task.run_finished'))).toEqual({
    runtime, ...(expected ? { model: expected } : {}), modelSource: source, ...(cliVersion ? { cliVersion } : {}),
    durationMs: expect.any(Number), reason,
  })
  expect((await data('task.started'))).toEqual({
    runtime, ...((sent || catalog) ? { model: sent || catalog } : {}), ...(cliVersion ? { cliVersion } : {}),
    modelSource: sent && configured ? 'flag' : catalog ? 'expected' : 'default', agentProfileVersion,
    queuedMs: expect.any(Number), readySince: expect.any(Number), heldBy: null,
  })
  expect(await data('run.finished')).toMatchObject({ agentProfileVersion, modelSource: source, ...(expected ? { model: expected } : {}) })
  expect(ctx.projects.task(task.id)?.attempt).toMatchObject({ agentId: cook.id, agentProfileVersion })
  if (!unavailable && !remember) expect(ctx.bots.get(cook.id)?.profileVersion).toBe(2)
  if (!expected) expect(await data('run.finished')).not.toHaveProperty('model')
  if (remember) {
    const next = await call(windowHost, 'tasks.create', { projectId: project.id, name: 'Write the specials', agentId: cook.id }) as Task
    await call(windowHost, 'tasks.start', next.id)
    await expect.poll(async () => (await ctx.log.query({ taskCode: next.code, eventPrefix: 'task.started' })).entries[0]?.data)
      .toMatchObject({ model: 'gpt-z', modelSource: 'expected' })
    await expect.poll(async () => (await ctx.log.query({ taskCode: next.code, eventPrefix: 'run.finished' })).entries[0]?.data)
      .toMatchObject({ model: 'gpt-z', modelSource: 'reported' })
  }
})

it('keeps who set each step of a task going: the window, a paired device, a linked computer, the agent', async () => {
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Two-Table Cafe', goal: 'Open on Friday.' })
  const task = await call(windowHost, 'tasks.create', { projectId: project.id, name: 'Write the menu', agentId: cook.id }) as Task

  await call(tablet, 'tasks.start', task.id)
  await inReview(task)
  // The task itself keeps who added it and who started it last, for every computer that works on the project.
  expect(ctx.projects.task(task.id)).toMatchObject({ createdBy: 'person:window', startedBy: 'person:Kitchen tablet' })
  await call(studio, 'tasks.sendBack', task.id, 'Add the prices.')
  await inReview(task)
  expect(ctx.projects.task(task.id)).toMatchObject({ createdBy: 'person:window', startedBy: 'computer:node-studio' })
  await call(windowHost, 'tasks.approve', task.id)

  expect(ctx.projects.task(task.id)?.status).toBe('Done')
  for (const entry of (await ctx.log.query({ eventPrefix: 'task.run_finished' })).entries.reverse()) {
    expect(entry.data).toMatchObject({ durationMs: expect.any(Number) })
    expect((entry.data as { durationMs: number }).durationMs).toBeGreaterThanOrEqual(0)
  }
  expect((await steps(task))).toEqual([
    'task.created person:window',
    'task.started person:Kitchen tablet',
    `task.finished agent:${cook.id}`,
    'task.run_finished person:Kitchen tablet',
    'task.sent_back computer:node-studio',
    'task.merged_main null',
    'task.started computer:node-studio',
    `task.finished agent:${cook.id}`,
    'task.run_finished computer:node-studio',
    'task.approved person:window',
    'task.done person:window',
  ])
})

it('says who stopped a task, and names Sparky and the reviewer when they act on their own', async () => {
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Two-Table Cafe', goal: '' })
  // Made by the app with nobody named: the journal says nobody, never a guess.
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Write the menu', agentId: cook.id })
  hold = new Promise(resolve => { release = resolve })
  // The board that runs on its own starts it; the person stops it from the window.
  ctx.work.start(task.id, { kind: 'sparky' })
  await expect.poll(() => steps(task)).toContain('task.started sparky')
  await call(windowHost, 'tasks.stop', task.id)
  await expect.poll(() => ctx.work.states().length).toBe(0)
  expect((await steps(task))).toEqual(['task.created null', 'task.started sparky', 'task.stopped person:window', 'task.run_finished sparky'])

  expect(ctx.projects.task(task.id)?.createdBy).toBeUndefined()
  expect(ctx.projects.task(task.id)?.startedBy).toBe('sparky')
  hold = undefined
  // Started again with nobody named: the last starter is not kept as if it were this one's.
  ctx.work.start(task.id)
  expect(ctx.projects.task(task.id)?.startedBy).toBeUndefined()
  await inReview(task)
  ctx.work.sendBack(task.id, 'Add the prices.', 'reviewer')
  await inReview(task)
  expect(await decisions(task)).toEqual([
    expect.objectContaining({ by: 'reviewer', data: { decision: 'sent-back', waitedMs: expect.any(Number), by: 'reviewer' } }),
    // Restarting without a named initiator closes the wait from the person's stop.
    expect.objectContaining({ by: null, data: { decision: 'dismissed', waitedMs: expect.any(Number), by: null } }),
  ])
  expect((await steps(task)).slice(4)).toEqual([
    'task.started null',
    `task.finished agent:${cook.id}`,
    'task.run_finished null',
    'task.sent_back reviewer',
    'task.merged_main null',
    'task.started reviewer',
    `task.finished agent:${cook.id}`,
    'task.run_finished reviewer',
  ])
})

it('keeps who set each step of a merge and of a review going', async () => {
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Two-Table Cafe', goal: '' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Write the menu', agentId: cook.id })
  const self = ctx.nodes.self()
  const lines = async (prefix: string): Promise<string[]> => (await ctx.log.query({ taskCode: task.code, eventPrefix: prefix })).entries.reverse().map(entry => `${entry.event} ${String(entry.by)}`)

  ctx.projects.setMerger(project.id, { nodeId: self.id, agentId: cook.id, name: 'Cook' })
  const card = { id: 'merge-1', head: 'head', pr: 'https://github.com/cafe/site/pull/1', summary: '', reason: '' }
  ctx.projects.recordMerge(task, { ...card, state: 'ready' }, { kind: 'sparky' })
  ctx.projects.recordMerge(task, { ...card, state: 'merging' }, { kind: 'person' })
  ctx.projects.recordMerge(task, { ...card, state: 'merged' }, { kind: 'person' })
  expect((await lines('merge.'))).toEqual(['merge.prepared sparky', 'merge.ready sparky', 'merge.merging person:window', 'merge.merged person:window'])

  const reviewer = ctx.bots.create({ name: 'Reviewer', role: 'reviewer', runtime: 'builtin', model: '', instructions: '' })
  ctx.effect(() => ctx.runtimes.add({ ...fake, id: 'builtin' }))
  hold = new Promise(resolve => { release = resolve })
  ctx.projects.setReview(project.id, 'reviewer')
  const current = ctx.projects.record(task.id, { status: 'Review', result: 'The menu is written.', reviewAttempt: 'review-1' })
  const record = { id: 'review-1', projectId: project.id, taskId: task.id, round: 1, agentId: reviewer.id, agentName: reviewer.name, nodeId: self.id, nodeName: self.name, source: reviewSource(current), prompt: 'Review', createdAt: Date.now(), state: 'queued' as const, note: '' }
  ctx.projects.createReview(record)
  await expect.poll(() => ctx.projects.reviewRecord(project.id, record.id)?.state, { timeout: 5_000 }).toBe('reviewing')
  // The paired device requests the stop, and the reviewer records the cancellation.
  await call(tablet, 'tasks.stop', task.id)
  await expect.poll(() => lines('review.'))
    .toEqual(['review.queued null', 'review.started reviewer', 'review.stopped person:Kitchen tablet', 'review.cancelled reviewer'])
})

it('knows a paired device by the name it was paired with, and a linked computer by its node', async () => {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Two-Table Cafe', goal: '' })
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const access = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
  await access.enable()
  try {
    /** Pair, connect as the page or the other computer does, and add one task. */
    const add = async (pairing: Record<string, unknown>, name: string): Promise<Task> => {
      const paired = pairing.node !== undefined ? undefined : await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: access.pair().pairing?.code, ...pairing }) })
      const { token, deviceId } = paired === undefined ? legacyComputer(dataDir, 'Studio', 'node-studio')
        : await paired.json() as { token: string; deviceId: string }
      if (paired !== undefined) access.setScope(deviceId, 'act')
      const ticket = await fetch(`${base}/ticket`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${(await ticket.json() as { ticket: string }).ticket}`)
      await new Promise(resolve => socket.once('open', resolve))
      const answer = new Promise<{ result?: Task; error?: string }>(resolve => socket.on('message', raw => {
        const message = JSON.parse(String(raw)) as { id?: number; result?: Task; error?: string }
        if (message.id === 1) resolve(message)
      }))
      socket.send(JSON.stringify({ id: 1, method: 'tasks.create', args: [{ projectId: project.id, name }] }))
      const made = (await answer).result
      socket.close()
      if (made === undefined) throw new Error('The task was not made.')
      return made
    }
    expect((await steps(await add({ name: 'Kitchen tablet' }, 'Write the menu')))).toEqual(['task.created person:Kitchen tablet'])
    expect((await steps(await add({ name: 'Studio', node: { id: 'node-studio' } }, 'Print the menu')))).toEqual(['task.created computer:node-studio'])
  } finally {
    await access.stop()
  }
})

it.each(['person', 'sparky'] as const)('counts a no-folder approval by %s, but not a manual closing', async kind => {
  await ctx.plugin(Health, { dataDir })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Approval journal', goal: '' })
  const approved = ctx.projects.createTask({ projectId: project.id, name: 'Approved' })
  const manual = ctx.projects.createTask({ projectId: project.id, name: 'Closed by hand' })
  ctx.projects.record(approved.id, { status: 'Review' })
  ctx.projects.record(manual.id, { status: 'Review' })
  await call(windowHost, 'tasks.update', manual.id, { status: 'Done' })
  expect((await steps(manual)).slice(-1)).toEqual(['task.done person:window'])
  expect((await steps(manual)).some(line => line.startsWith('task.approved'))).toBe(false)
  expect(await decisions(manual)).toEqual([expect.objectContaining({
    by: 'person:window', data: { decision: 'done', waitedMs: expect.any(Number), by: 'person:window' },
  })])
  expect((await ctx.health.report()).day?.approved).toBe(0)

  if (kind === 'person') await call(windowHost, 'tasks.approve', approved.id)
  else await ctx.work.approve(approved.id, false, { kind })
  const actor = kind === 'person' ? 'person:window' : kind
  expect(ctx.projects.task(approved.id)?.status).toBe('Done')
  expect((await steps(approved, true)).slice(-3)).toEqual([
    `task.approved ${actor}`, `task.person_decided ${actor}`, `task.done ${actor}`,
  ])
  expect((await steps(approved)).filter(line => line.startsWith('task.approved'))).toHaveLength(1)
  expect(await decisions(approved)).toEqual([expect.objectContaining({
    by: actor, data: { decision: 'approved', waitedMs: expect.any(Number), by: actor },
  })])
  expect((await ctx.health.report()).day?.approved).toBe(1)
})

it.each([
  { host: windowHost, actor: 'person:window' },
  { host: { ...tablet, scope: 'coordinate' as const, device: 'Helper' }, actor: 'coordinator:Helper' },
  { host: { ...studio, asking: { for: { kind: 'coordinator' as const, name: 'Helper' }, scope: 'coordinate' as const } }, actor: 'computer:node-studio/coordinator:Helper' },
])('journals a send-back from $actor while the card is awaiting merge', async ({ host, actor }) => {
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe', goal: '' })
  const task = await call(windowHost, 'tasks.create', { projectId: project.id, name: 'Menu', agentId: cook.id }) as Task
  ctx.projects.record(task.id, { status: 'Review', dispatchState: 'awaiting_merge', reviewNotice: 'Stopped by the person.' })
  expect(await decisions(task)).toEqual([])

  await call(host, 'tasks.sendBack', task.id, 'Add the prices.')
  expect(await decisions(task)).toEqual([expect.objectContaining({
    by: actor, data: { decision: 'sent-back', waitedMs: expect.any(Number), by: actor },
  })])
  expect((await ctx.log.query({ taskId: task.id, eventPrefix: 'task.sent_back' })).entries).toEqual([
    expect.objectContaining({ by: actor, data: { note: 'Add the prices.' } }),
  ])
  await inReview(task)
})

it('leaves a folder-less task open when a reviewer approves it', async () => {
  await ctx.plugin(Health, { dataDir })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Reviewer journal', goal: '' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Needs a folder' })
  ctx.projects.record(task.id, { status: 'Review' })
  await ctx.work.approve(task.id, true)
  expect(ctx.projects.task(task.id)?.status).toBe('Review')
  expect((await steps(task)).some(line => /^task\.(approved|done) /.test(line))).toBe(false)
  expect((await ctx.health.report()).day?.approved).toBe(0)
})

it('resolves repeated codes and waits only within the coordinator’s project', async () => {
  const host: ApiHost = { ...tablet, scope: 'coordinate' }
  const api = createApi(ctx, host)
  const client = { call: async (method: string, args: unknown[]) => api.handlers[method]!(...args) } as CoordinatorClient
  try {
    const orgId = ctx.orgs.active()
    const projects = ['Cafe', 'Bakery'].map(name => projectWithCheckout(ctx, dataDir, { orgId, name }))
    const boards = projects.map(project => Array.from({ length: 5 }, (_, index) => ctx.projects.createTask({
      projectId: project.id, name: `${project.name} ${index}`, prompt: project.name, acceptance: `Check ${project.name}`,
    })))
    const first = boards[0]![4]!
    const second = boards[1]![4]!
    const parent = boards[0]![3]!
    const foreignParent = boards[1]![3]!
    expect(first.code).toBe('TASK-5')
    expect(second.code).toBe(first.code)

    const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
    const draft = { project: first.projectId, name: 'Later', prompt: 'Continue', agent: cook.id, computer: ctx.nodes.self().id }
    const made = await callTool(client, 'task_create', { ...draft, waits: ['TASK-5'] }) as { id: string }
    expect(ctx.projects.task(made.id)?.parents).toEqual([first.id])
    await expect(callTool(client, 'task_create', { ...draft, waits: [second.id] })).rejects.toThrow(/not found in this project/)

    await callTool(client, 'task_update', {
      project: first.projectId, task: 'TASK-5', name: 'Updated cafe', prompt: 'New cafe text', acceptance: 'New cafe check', waits: ['TASK-4'],
    })
    expect(ctx.projects.task(first.id)).toMatchObject({ name: 'Updated cafe', prompt: 'New cafe text', acceptance: 'New cafe check', parents: [parent.id] })
    expect(ctx.projects.task(second.id)).toEqual(second)

    await expect(callTool(client, 'task_update', { project: first.projectId, task: second.id, prompt: 'Foreign edit' })).rejects.toThrow(/not found in this project/)
    await expect(callTool(client, 'task_update', { project: first.projectId, task: first.id, waits: [foreignParent.id] })).rejects.toThrow(/not found in this project/)
    const warnings = (await ctx.log.query({ level: 'warn', eventPrefix: 'task.code_repeated' })).entries
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.msg).toContain(first.projectId)
    expect(warnings[0]?.msg).toContain(second.projectId)

    ctx.projects.removeTask(second.id)
    await expect(callTool(client, 'task_update', { project: second.projectId, task: 'TASK-5', prompt: 'Deleted edit' })).rejects.toThrow(/not found in this project/)
    expect(ctx.projects.task(first.id)?.prompt).toBe('New cafe text')
  } finally { api.dispose() }
})

it.each([false, true])('lets a coordinator run tasks and keeps its identity (linked: %s)', async linked => {
  const asking = { for: { kind: 'coordinator' as const, name: 'Helper' }, scope: 'coordinate' as const }
  expect(askingOf(asking)).toEqual(asking)
  expect(askingOf({ ...asking, scope: 'act' })).toBeUndefined()
  const host: ApiHost = linked ? { ...studio, asking } : { ...tablet, scope: 'coordinate', device: 'Helper' }
  const actor = linked ? 'computer:node-studio/coordinator:Helper' : 'coordinator:Helper'
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe', goal: '' })
  const task = await call(host, 'tasks.create', { projectId: project.id, name: 'Menu', agentId: cook.id }) as Task
  await call(host, 'tasks.update', task.id, { name: 'New menu' })
  await call(host, 'tasks.update', task.id, { priority: 'High' })
  for (const status of ['Done', 'Backlog']) {
    ctx.projects.updateTask(task.id, { status: 'Review' })
    await expect(call(host, 'tasks.update', task.id, { status })).rejects.toThrow("A coordinator cannot change a task's column: start, stop or send it back instead.")
    expect(ctx.projects.task(task.id)?.status).toBe('Review')
  }
  for (const allowed of [tablet, windowHost]) {
    await call(allowed, 'tasks.update', task.id, { status: 'Done' })
    expect(ctx.projects.task(task.id)?.status).toBe('Done')
    await call(allowed, 'tasks.update', task.id, { status: 'Backlog' })
  }
  hold = new Promise(resolve => { release = resolve })
  await call(host, 'tasks.start', task.id)
  await expect.poll(() => steps(task)).toContain('task.started ' + actor)
  await call(host, 'tasks.stop', task.id)
  await expect.poll(() => ctx.work.states().length).toBe(0)
  release()
  hold = undefined
  await call(host, 'tasks.start', task.id)
  await inReview(task)
  await call(host, 'tasks.sendBack', task.id, 'Add prices')
  await inReview(task)
  expect(ctx.projects.task(task.id)).toMatchObject({ name: 'New menu', createdBy: actor, startedBy: actor })
  expect((await steps(task))).toContain('task.created ' + actor)
  expect((await steps(task))).toContain('task.stopped ' + actor)
  expect((await steps(task))).toContain('task.sent_back ' + actor)
  for (const method of ['tasks.approve', 'tasks.mergeDecision', 'tasks.windowMergeDecision', 'plans.approve']) {
    await expect(call(host, method, task.id, 'request', true)).rejects.toThrow('A coordinator cannot approve: the person approves.')
  }
  await expect(call(host, 'bots.remove', cook.id)).rejects.toThrow('on the computer itself')
  if (!linked) await expect(call(host, 'nodes.call', 'other', 'tasks.approve', [task.id])).rejects.toThrow('A coordinator cannot approve: the person approves.')
})

const approvalCalls = [
  { method: 'chats.answer', rest: [true], spy: () => vi.spyOn(ctx.chats, 'answer') },
  { method: 'projects.setReview', rest: ['reviewer'], spy: () => vi.spyOn(ctx.projects, 'setReview') },
  { method: 'projects.setMergePolicy', rest: [[], 1_000], spy: () => vi.spyOn(ctx.projects, 'setMergePolicy') },
]

it.each(approvalCalls)('refuses a paired coordinator calling $method', async ({ method, rest, spy }) => {
  const target = spy()
  try {
    await expect(call({ ...tablet, scope: 'coordinate' }, method, 'id', ...rest)).rejects.toThrow('A coordinator cannot approve: the person approves.')
    expect(target).not.toHaveBeenCalled()
  } finally {
    target.mockRestore()
  }
})

it.each(approvalCalls)('refuses a linked coordinator calling $method', async ({ method, rest, spy }) => {
  const target = spy()
  try {
    const host: ApiHost = { ...studio, asking: { for: { kind: 'coordinator', name: 'Helper' }, scope: 'coordinate' } }
    await expect(call(host, method, 'id', ...rest)).rejects.toThrow('A coordinator cannot approve: the person approves.')
    expect(target).not.toHaveBeenCalled()
  } finally {
    target.mockRestore()
  }
})

it.each(approvalCalls)('refuses coordinator nodes.call forwarding for $method', async ({ method, rest }) => {
  const forward = vi.spyOn(ctx.nodes, 'call')
  try {
    const hosts: ApiHost[] = [
      { ...tablet, scope: 'coordinate' },
      { ...studio, asking: { for: { kind: 'coordinator', name: 'Helper' }, scope: 'coordinate' } },
    ]
    for (const host of hosts) {
      await expect(call(host, 'nodes.call', 'node-studio', method, ['id', ...rest])).rejects.toThrow('A coordinator cannot approve: the person approves.')
    }
    expect(forward).not.toHaveBeenCalled()
  } finally {
    forward.mockRestore()
  }
})

it('allows merge policy edits in the window and refuses a paired device sending paths and lines', async () => {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Merge policy', goal: '' })
  await expect(call(tablet, 'projects.setMergePolicy', project.id, ['private/**'], 1500)).rejects.toThrow('on the computer itself')
  expect(ctx.projects.project(project.id)?.mergeMaxLines).toBe(600)
  await expect(call(windowHost, 'projects.setMergePolicy', project.id, ['private/**'], 1500)).resolves.toMatchObject({
    mergeSensitivePaths: ['private/**'], mergeMaxLines: 1500,
  })
})

it.each(approvalCalls)('requires the window for $method', async ({ method, rest, spy }) => {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Approvals', goal: '' })
  const target = spy()
  try {
    await expect(call(tablet, method, project.id, ...rest)).rejects.toThrow('PerkOS Runtime')
    expect(target).not.toHaveBeenCalled()
    await call(windowHost, method, project.id, ...rest)
    expect(target).toHaveBeenCalledExactlyOnceWith(project.id, ...rest)
  } finally {
    target.mockRestore()
  }
})

it.each([false, true])('allows coordination reads, acknowledgments, drop-wait and review-again (linked: %s)', async linked => {
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  const host: ApiHost = linked
    ? { ...studio, asking: { for: { kind: 'coordinator', name: 'Helper' }, scope: 'coordinate' } }
    : { ...tablet, scope: 'coordinate', device: 'Helper' }
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coordination', goal: '' })
  const parent = ctx.projects.createTask({ projectId: project.id, name: 'Dependency' })
  ctx.projects.record(parent.id, { status: 'Review' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Waiting task', parents: [parent.id] })
  const drop = ctx.coordinator.ask(task, 'Drop the wait?', { kind: 'drop-wait', parentId: parent.id, label: 'Drop wait' })
  const acknowledge = ctx.coordinator.ask(task, 'Already handled elsewhere')
  const result = await call(host, 'coordination.get', project.id) as { messages: Array<{ id: string }> }
  expect(result.messages.map(message => message.id)).toEqual(expect.arrayContaining([drop, acknowledge]))

  await call(host, 'coordination.done', project.id, acknowledge)
  expect(ctx.coordinator.messages(project.id).find(message => message.id === acknowledge)?.ok).toBe(true)
  const update = vi.spyOn(ctx.projects, 'updateTask')
  await call(host, 'coordination.act', project.id, drop)
  expect(update).toHaveBeenCalledWith(task.id, { parents: [] }, linked
    ? { kind: 'computer', nodeId: 'node-studio', for: { kind: 'coordinator', name: 'Helper' } }
    : { kind: 'coordinator', name: 'Helper' })
  update.mockRestore()
  expect(ctx.projects.task(task.id)?.parents ?? []).toEqual([])
  expect(ctx.coordinator.messages(project.id).find(message => message.id === drop)).toMatchObject({ ok: true, answer: expect.stringContaining('no longer waits') })

  ctx.projects.record(task.id, { status: 'Review' })
  const review = ctx.coordinator.ask(ctx.projects.task(task.id)!, 'Review again?', { kind: 'review-again', label: 'Review again' })
  await call(host, 'coordination.act', project.id, review)
  // Without a local repair service, the request is carried to the owner for review.
  expect(ctx.coordinator.messages(project.id).find(message => message.id === review)).toMatchObject({ ok: true, answer: expect.stringContaining('reviewing') })
  expect(ctx.oplog.get(`project:${project.id}`, 'coordination', review)?.['carry']).toBe(true)
  expect(ctx.projects.task(task.id)?.status).toBe('Review')
  expect((await steps(task)).some(line => /^task\.(approved|done) /.test(line))).toBe(false)
})

it('carries a coordinator statement to a linked computer without widening its rights', async () => {
  const host: ApiHost = { ...tablet, scope: 'coordinate', device: 'Helper' }
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe', goal: '' })
  const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, asking) => {
    expect(askingOf(JSON.parse(JSON.stringify(asking)))).toEqual({ for: { kind: 'coordinator', name: 'Helper' }, scope: 'coordinate' })
    return call({ ...studio, asking }, method, ...args)
  })
  try {
    const task = await call(host, 'nodes.call', 'node-studio', 'tasks.create', [{ projectId: project.id, name: 'Menu' }]) as Task
    expect(task.createdBy).toBe('computer:node-studio/coordinator:Helper')
    expect((await steps(task))).toEqual(['task.created computer:node-studio/coordinator:Helper'])
    ctx.projects.updateTask(task.id, { status: 'Review' })
    await expect(call(host, 'nodes.call', 'node-studio', 'tasks.update', [task.id, { status: 'Done' }])).rejects.toThrow("A coordinator cannot change a task's column: start, stop or send it back instead.")
    expect(ctx.projects.task(task.id)?.status).toBe('Review')
  } finally {
    forward.mockRestore()
  }
})

it('forwards a coordinator send-back for a linked task waiting to merge without recording approval', async () => {
  const host: ApiHost = { ...tablet, scope: 'coordinate', device: 'Helper' }
  const owner = ctx.nodes.self()
  const source = { id: 'node-studio', name: 'Studio' }
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe', goal: '' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: cook.id })
  ctx.projects.record(task.id, { status: 'Review', dispatchState: 'awaiting_merge', reviewNotice: 'Stopped by the person.' })
  expect(ctx.projects.task(task.id)?.ownerNode).toBe(owner.id)
  expect(await decisions(task)).toEqual([])

  // Route both ends of the call against the same shared board.
  const self = vi.spyOn(ctx.nodes, 'self').mockReturnValue(source)
  const list = vi.spyOn(ctx.nodes, 'list').mockReturnValue([{
    ...owner, state: 'online', url: 'http://studio.test', linkedAt: 0, queued: [],
  }])
  const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, asking) => {
    expect(nodeId).toBe(owner.id)
    expect(ctx.projects.task(task.id)).toMatchObject({
      dispatchState: 'awaiting_merge', reviewNotice: 'Stopped by the person.',
    })
    self.mockReturnValue(owner)
    return call({ ...studio, asking }, method, ...args)
  })
  try {
    await call(host, 'tasks.sendBack', task.id, 'Add the prices.')
    expect(forward).toHaveBeenCalledOnce()
    expect(ctx.projects.task(task.id)?.reviewNotice).not.toBe('Person decided.')
    const actor = 'computer:node-studio/coordinator:Helper'
    expect(await decisions(task)).toEqual([expect.objectContaining({
      by: actor, data: { decision: 'sent-back', waitedMs: expect.any(Number), by: actor },
    })])
    expect(await steps(task)).toContain(`task.sent_back ${actor}`)
    await inReview(task)
  } finally {
    forward.mockRestore()
    list.mockRestore()
    self.mockRestore()
  }
})

it('changes only the reviewed delivery on its owner even if the laptop still shows an older one', async () => {
  const owner = ctx.nodes.self()
  const source = { id: 'node-studio', name: 'Laptop' }
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: cook.id })
  const seen = ctx.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewTree: 'first' })
  const revision = reviewDeliveryRevision(seen)
  const self = vi.spyOn(ctx.nodes, 'self').mockReturnValue(source)
  const list = vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, state: 'online', url: 'http://studio.test', linkedAt: 0, queued: [] }])
  const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, asking) => {
    expect(nodeId).toBe(owner.id)
    self.mockReturnValue(owner)
    ctx.projects.record(task.id, { result: 'Second delivery', reviewTree: 'second' })
    return call({ ...studio, asking }, method, ...args)
  })
  linkGrants.set(ctx.root, () => ({
    agents: 'all', projects: 'all', may: ['see state', 'approve and merge'], givenAt: 0, givenBy: owner.id, completed: 0,
  }))
  try {
    await expect(call(windowHost, SEND_BACK_REVIEW, task.id, 'Add prices.', revision)).rejects.toThrow('This delivery changed')
    expect(forward).toHaveBeenCalledWith(owner.id, SEND_BACK_REVIEW, [task.id, 'Add prices.', revision], expect.anything(), { projectId: task.projectId })
    const current = ctx.projects.task(task.id)!
    expect(current).toMatchObject({ status: 'Review', reviewTree: 'second' })
    expect(current.notes).toBeUndefined()
    const exact = reviewDeliveryRevision(current)
    await call({ ...studio, asking: { for: { kind: 'person' } } }, SEND_BACK_REVIEW, task.id, 'Add prices.', exact)
    expect(ctx.projects.task(task.id)?.notes).toEqual([expect.objectContaining({ text: 'Add prices.', reviewRevision: exact })])
    await expect(call(windowHost, SEND_BACK_REVIEW, task.id, 'Add prices.', exact)).rejects.toThrow('This delivery changed')
    expect(ctx.projects.task(task.id)?.notes).toHaveLength(1)
    await inReview(task)
  } finally {
    forward.mockRestore()
    list.mockRestore()
    self.mockRestore()
  }
})

it('holds an exact linked send-back on the owner until its merge receipt is resolved', async () => {
  const owner = ctx.nodes.self()
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  ctx.projects.setMerger(project.id, { nodeId: owner.id, name: owner.name, agentId: cook.id })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: cook.id })
  const pr = 'https://github.com/test/cafe/pull/1', head = 'a'.repeat(40)
  const reviewing = ctx.projects.record(task.id, { status: 'Review', dispatchState: 'awaiting_merge', pr, approvedHead: head })
  const card = { id: 'merge', state: 'merging', pr, head, summary: '', reason: '' }
  ctx.projects.recordMerge(reviewing, card)
  ctx.projects.recordMergeSubmission(reviewing, card, {
    receiptId: 'b'.repeat(64), requestId: card.id, pr, head, baseRef: 'main', actor: 'person:window', at: Date.now(),
  })
  linkGrants.set(ctx.root, () => ({
    agents: 'all', projects: 'all', may: ['see state', 'approve and merge'], givenAt: 0, givenBy: owner.id, completed: 0,
  }))
  const host: ApiHost = { ...studio, asking: { for: { kind: 'person' } } }
  const pending = ctx.projects.task(task.id)!
  await expect(call(host, SEND_BACK_REVIEW, task.id, 'Add prices.', reviewDeliveryRevision(pending)))
    .rejects.toThrow('merge outcome is unconfirmed')
  expect(ctx.projects.task(task.id)).toEqual(pending)

  ctx.projects.recordMerge(pending, { ...card, state: 'merged' })
  const verified = reviewDeliveryRevision(ctx.projects.task(task.id)!)
  await call(host, SEND_BACK_REVIEW, task.id, 'Add prices.', verified)
  expect(ctx.projects.task(task.id)?.notes).toEqual([expect.objectContaining({ text: 'Add prices.', reviewRevision: verified })])
  await inReview(task)
})

it('opens an original copy from a linked owner only within the granted project and agent', async () => {
  const owner = ctx.nodes.self()
  const source = { id: 'node-studio', name: 'Laptop' }
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const another = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: cook.id })
  const folder = mkdirSync(join(dataDir, 'delivery-source'), { recursive: true })!
  writeFileSync(join(folder, 'menu.txt'), 'First revision')
  const runId = 'delivery-run'
  const captured = await captureDeliveryFiles(folder, ['menu.txt'], new AbortController().signal, { dataDir, taskId: task.id, runId })
  ctx.projects.record(task.id, { status: 'Review', folderDeliveries: [{ ...captured, runId, attempt: 1, copiedOn: owner.id }] })
  const self = vi.spyOn(ctx.nodes, 'self').mockReturnValue(source)
  const list = vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, state: 'online', url: 'http://studio.test', linkedAt: 0, queued: [] }])
  let permission: LinkPermission = {
    agents: [cook.id], projects: [project.id], may: ['see state'], givenAt: 0, givenBy: owner.id, completed: 0,
  }
  linkGrants.set(ctx.root, () => permission)
  const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, asking) => {
    expect(nodeId).toBe(owner.id)
    self.mockReturnValue(owner)
    try { return await call({ ...studio, asking }, method, ...args) }
    finally { self.mockReturnValue(source) }
  })
  try {
    writeFileSync(join(folder, 'menu.txt'), 'The live file changed')
    await expect(call(windowHost, FOLDER_DELIVERY_FILE, task.id, runId, 'menu.txt'))
      .resolves.toBe(Buffer.from('First revision').toString('base64'))
    expect(forward).toHaveBeenCalledWith(owner.id, FOLDER_DELIVERY_FILE, [task.id, runId, 'menu.txt'], expect.anything())
    permission = { ...permission, projects: [another.id] }
    await expect(call(windowHost, FOLDER_DELIVERY_FILE, task.id, runId, 'menu.txt')).rejects.toThrow('saved copy')
    permission = { ...permission, projects: [project.id], agents: [] }
    await expect(call(windowHost, FOLDER_DELIVERY_FILE, task.id, runId, 'menu.txt')).rejects.toThrow('saved copy')
  } finally {
    forward.mockRestore()
    list.mockRestore()
    self.mockRestore()
    linkGrants.delete(ctx.root)
  }
})

it('checks a saved file anchor on its owner before applying a linked review note', async () => {
  const owner = ctx.nodes.self()
  const source = { id: 'node-studio', name: 'Laptop' }
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: cook.id })
  const folder = mkdirSync(join(dataDir, 'feedback-source'), { recursive: true })!
  writeFileSync(join(folder, 'menu.txt'), 'First revision')
  const runId = 'file-review-run'
  const captured = await captureDeliveryFiles(folder, ['menu.txt'], new AbortController().signal, { dataDir, taskId: task.id, runId })
  const original = { ...captured, runId, attempt: 1, copiedOn: owner.id }
  const seen = ctx.projects.record(task.id, {
    status: 'Review', attempt: { runId, attemptId: task.id + ':1', runNumber: 1, agentId: cook.id }, folderDeliveries: [original],
  })
  const revision = reviewDeliveryRevision(seen)
  const anchor = { kind: 'file', runId, attempt: 1, path: 'menu.txt', sha256: captured.files[0]!.sha256 } satisfies ReviewFeedbackAnchor
  const self = vi.spyOn(ctx.nodes, 'self').mockReturnValue(source)
  const list = vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, state: 'online', url: 'http://studio.test', linkedAt: 0, queued: [] }])
  let changeOnOwner = true
  let permission: LinkPermission = {
    agents: [cook.id], projects: [project.id], may: ['see state', 'approve and merge'], givenAt: 0, givenBy: owner.id, completed: 0,
  }
  linkGrants.set(ctx.root, () => permission)
  const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, asking) => {
    expect(nodeId).toBe(owner.id)
    self.mockReturnValue(owner)
    try {
      if (changeOnOwner) {
        ctx.projects.record(task.id, { folderDeliveries: [{ ...original, files: [{ ...captured.files[0]!, sha256: '0'.repeat(64) }] }] })
      }
      return await call({ ...studio, asking }, method, ...args)
    } finally { self.mockReturnValue(source) }
  })
  try {
    await expect(call(windowHost, SEND_BACK_REVIEW_ANCHOR, task.id, 'Change the price.', revision, { ...anchor, path: '../outside.txt' }))
      .rejects.toThrow('Choose a file or acceptance criterion')
    expect(forward).not.toHaveBeenCalled()
    await expect(call(windowHost, SEND_BACK_REVIEW_ANCHOR, task.id, 'Change the price.', revision, anchor))
      .rejects.toThrow('review reference is no longer available')
    expect(ctx.projects.task(task.id)?.notes).toBeUndefined()
    changeOnOwner = false
    self.mockReturnValue(owner)
    ctx.projects.record(task.id, { folderDeliveries: [original] })
    self.mockReturnValue(source)
    permission = { ...permission, may: ['see state'] }
    await expect(call(windowHost, SEND_BACK_REVIEW_ANCHOR, task.id, 'Change the price.', revision, anchor))
      .rejects.toThrow('This link may not send this review back')
    permission = { ...permission, may: ['see state', 'approve and merge'] }
    await call(windowHost, SEND_BACK_REVIEW_ANCHOR, task.id, 'Change the price.', revision, anchor)
    expect(ctx.projects.task(task.id)?.notes).toEqual([expect.objectContaining({
      text: 'Change the price.', reviewAnchor: anchor, reviewRevision: revision,
    })])
    expect(ctx.projects.task(task.id)?.feedback).toContain('menu.txt from saved attempt 1')
  } finally {
    forward.mockRestore()
    list.mockRestore()
    self.mockRestore()
    linkGrants.delete(ctx.root)
  }
  await inReview(task)
})

it('links feedback to the exact text of the chosen acceptance criterion', async () => {
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: cook.id,
    acceptance: 'Show all dishes\n\nInclude tax' })
  const seen = ctx.projects.record(task.id, { status: 'Review', result: 'First delivery' })
  const revision = reviewDeliveryRevision(seen)
  const anchor = { kind: 'criterion', line: 3, text: 'Include tax' } satisfies ReviewFeedbackAnchor
  await expect(call(windowHost, SEND_BACK_REVIEW_ANCHOR, task.id, 'It is missing.', revision, { ...anchor, line: 2 }))
    .rejects.toThrow('review reference is no longer available')
  await expect(call(windowHost, SEND_BACK_REVIEW_ANCHOR, task.id, 'It is missing.', revision, { ...anchor, text: 'Include tips' }))
    .rejects.toThrow('review reference is no longer available')
  await call(windowHost, SEND_BACK_REVIEW_ANCHOR, task.id, 'It is missing.', revision, anchor)
  expect(ctx.projects.task(task.id)?.notes).toEqual([expect.objectContaining({ reviewAnchor: anchor, reviewRevision: revision })])
  expect(ctx.projects.task(task.id)?.feedback).toContain('Include tax')
  await inReview(task)
})

it('verifies a Git diff line against the exact snapshot on its linked owner', async () => {
  const owner = ctx.nodes.self()
  const source = { id: 'node-studio', name: 'Laptop' }
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: cook.id })
  const folder = testCheckout(dataDir, join(dataDir, 'git-review-source'))
  writeFileSync(join(folder, 'menu.txt'), 'Bread\n')
  writeFileSync(join(folder, '.env'), 'SYNTHETIC_MARKER=one\n')
  const seen = ctx.projects.record(task.id, { status: 'Review', result: 'Menu delivered', worktree: folder })
  const self = vi.spyOn(ctx.nodes, 'self').mockReturnValue(source)
  const list = vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, state: 'online', url: 'http://studio.test', linkedAt: 0, queued: [] }])
  let permission: LinkPermission = {
    agents: [cook.id], projects: [project.id], may: ['see state', 'approve and merge'], givenAt: 0, givenBy: owner.id, completed: 0,
  }
  linkGrants.set(ctx.root, () => permission)
  let loseReply = false
  const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, asking) => {
    expect(nodeId).toBe(owner.id)
    self.mockReturnValue(owner)
    try {
      const result = await call({ ...studio, asking }, method, ...args)
      if (loseReply && method === SEND_BACK_REVIEW_ANCHOR) throw new Error('Link lost its reply.')
      return result
    } finally { self.mockReturnValue(source) }
  })
  const open = async () => {
    const result = await call(windowHost, 'tasks.diff', task.id) as TaskDiff
    const version = result.versions?.find(version => version.reviewPatch !== undefined)
    expect(version?.reviewPatch?.revision).toBe(reviewDeliveryRevision(seen))
    expect(version?.files.map(file => file.path)).toEqual(['menu.txt'])
    const row = version!.files[0]!.diff.split('\n').indexOf('+Bread') + 1
    expect(row).toBeGreaterThan(1)
    return { kind: 'git-line', path: 'menu.txt', row, patch: version!.reviewPatch!.id } as const
  }
  const send = (anchor: ReviewFeedbackAnchor) => call(windowHost, SEND_BACK_REVIEW_ANCHOR, task.id, 'Adjust wording.', reviewDeliveryRevision(seen), anchor)
  try {
    const anchor = await open()
    await expect(send({ ...anchor, row: 1 })).rejects.toThrow('diff line changed or is unavailable')
    await expect(send({ ...anchor, path: '.env' })).rejects.toThrow('review reference is no longer available')
    writeFileSync(join(folder, '.env'), 'SYNTHETIC_MARKER=two\n')
    await expect(send(anchor)).rejects.toThrow('diff line changed or is unavailable')
    expect(ctx.projects.task(task.id)?.notes).toBeUndefined()

    const refreshed = await open()
    expect(refreshed.patch).not.toBe(anchor.patch)
    const comment = (reference: ReviewFeedbackAnchor) => call(windowHost, COMMENT_ON_REVIEW, task.id, 'The added line is clear.', reviewCommentRevision(seen), reference)
    await expect(comment(anchor)).rejects.toThrow('could not verify this review reference')
    const receipt = await comment(refreshed)
    await expect(comment(refreshed)).resolves.toEqual(receipt)
    expect(ctx.projects.task(task.id)?.reviewComments).toEqual([expect.objectContaining({ anchor: refreshed })])
    expect(ctx.projects.task(task.id)?.notes).toBeUndefined()
    permission = { ...permission, may: ['see state'] }
    await expect(send(refreshed)).rejects.toThrow('This link may not send this review back')
    permission = { ...permission, may: ['see state', 'approve and merge'] }
    loseReply = true
    await expect(send(refreshed)).rejects.toThrow('Link lost its reply.')
    loseReply = false
    expect(ctx.projects.task(task.id)?.notes).toEqual([expect.objectContaining({
      text: 'Adjust wording.', reviewAnchor: refreshed, reviewRevision: reviewDeliveryRevision(seen),
    })])
    const saved = ctx.projects.task(task.id)?.notes?.[0]
    expect(ctx.projects.task(task.id)?.feedback).toContain('menu.txt · Diff line ' + refreshed.row)
    await expect(send(refreshed)).resolves.toEqual({ status: 'recorded', noteId: saved?.id, at: saved?.at })
    expect(forward).toHaveBeenLastCalledWith(owner.id, REVIEW_SEND_BACK_RECEIPT,
      [task.id, 'Adjust wording.', reviewDeliveryRevision(seen), refreshed], expect.anything())
    await expect(send({ ...refreshed, row: refreshed.row + 1 })).rejects.toThrow('This delivery changed')
    permission = { ...permission, projects: [] }
    await expect(send(refreshed)).rejects.toThrow('This link may not send this review back.')
    expect(ctx.projects.task(task.id)?.notes).toHaveLength(1)
  } finally {
    forward.mockRestore()
    list.mockRestore()
    self.mockRestore()
    linkGrants.delete(ctx.root)
  }
})

it('recovers an exact send-back after restart only for the same paired device and delivery', async () => {
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: cook.id })
  const initial = ctx.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewTree: 'first' })
  const revision = reviewDeliveryRevision(initial)
  const device = { ...tablet, deviceId: 'first-tablet' }
  const args = [task.id, 'Add prices.', revision]
  const editing = Promise.resolve()
  vi.spyOn(ctx.work, 'finishTaskEditing').mockReturnValue(editing)
  const start = vi.spyOn(ctx.work, 'start').mockImplementation(() => undefined)

  await expect(call(device, REVIEW_SEND_BACK_RECEIPT, ...args)).rejects.toThrow('This delivery changed')
  expect(ctx.projects.task(task.id)?.notes).toBeUndefined()
  const [receipt, duplicate] = await Promise.all([
    call(device, SEND_BACK_REVIEW, ...args), call(device, SEND_BACK_REVIEW, ...args),
  ])
  expect(duplicate).toEqual(receipt)
  expect(start).toHaveBeenCalledOnce()
  expect(ctx.projects.task(task.id)?.notes).toHaveLength(1)
  const original = ctx.projects.task(task.id)?.notes?.[0]
  expect(receipt).toEqual({ status: 'recorded', noteId: original?.id, at: original?.at })

  await ctx.fiber.dispose()
  await startRuntime()
  ctx.projects.record(task.id, { status: 'Review', result: 'Second delivery', reviewTree: 'second' })
  const future = ctx.projects.task(task.id)!
  const afterRestart = vi.spyOn(ctx.work, 'start').mockImplementation(() => undefined)
  await expect(call({ ...device, device: 'Renamed tablet' }, SEND_BACK_REVIEW, ...args)).resolves.toEqual(receipt)
  await expect(call({ ...device, deviceId: 'second-tablet' }, SEND_BACK_REVIEW, ...args)).rejects.toThrow('This delivery changed')
  await expect(call(device, SEND_BACK_REVIEW, task.id, 'Different feedback.', revision)).rejects.toThrow('This delivery changed')
  await expect(call(device, REVIEW_SEND_BACK_RECEIPT, task.id, 'Add prices.', reviewDeliveryRevision(future))).rejects.toThrow('This delivery changed')
  expect(ctx.projects.task(task.id)).toEqual(future)
  expect(afterRestart).not.toHaveBeenCalled()
})

it('records criterion evidence on the authorized owner and rejects stale delivery references', async () => {
  const owner = ctx.nodes.self()
  const source = { id: 'node-studio', name: 'Laptop' }
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: cook.id, acceptance: 'Show totals\nInclude tax' })
  const folder = mkdirSync(join(dataDir, 'criterion-source'), { recursive: true })!
  writeFileSync(join(folder, 'menu.txt'), 'Totals with tax')
  const runId = 'criterion-evidence-1'
  const captured = await captureDeliveryFiles(folder, ['menu.txt'], new AbortController().signal, { dataDir, taskId: task.id, runId })
  const original = { ...captured, runId, attempt: 1, copiedOn: owner.id }
  const seen = ctx.projects.record(task.id, {
    status: 'Review', attempt: { runId, attemptId: task.id + ':1', runNumber: 1, agentId: cook.id }, folderDeliveries: [original],
  })
  const revision = criterionEvidenceRevision(seen)!
  const criterion = { kind: 'criterion', line: 2, text: 'Include tax' }
  const artifact = { kind: 'file', runId, attempt: 1, path: 'menu.txt', sha256: captured.files[0]!.sha256 }
  const self = vi.spyOn(ctx.nodes, 'self').mockReturnValue(source)
  const list = vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, state: 'online', url: 'http://studio.test', linkedAt: 0, queued: [] }])
  let permission: LinkPermission = {
    agents: [cook.id], projects: [project.id], may: ['see state'], givenAt: 0, givenBy: owner.id, completed: 0,
  }
  linkGrants.set(ctx.root, () => permission)
  const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, asking) => {
    expect(nodeId).toBe(owner.id)
    self.mockReturnValue(owner)
    try { return await call({ ...studio, asking }, method, ...args) }
    finally { self.mockReturnValue(source) }
  })
  const link = (evidence = artifact, chosen = criterion) => call(windowHost, LINK_FOLDER_CRITERION_EVIDENCE, task.id, revision, chosen, evidence)
  try {
    await expect(link()).rejects.toThrow('may not link')
    permission = { ...permission, may: ['see state', 'approve and merge'] }
    await expect(link({ ...artifact, path: '../outside.txt' })).rejects.toThrow('Choose an acceptance criterion')
    await expect(link(artifact, { ...criterion, text: 'Include tips' })).rejects.toThrow('This review changed')
    writeFileSync(join(folder, 'menu.txt'), 'Changed in the working folder')
    await expect(call(windowHost, COMMENT_ON_REVIEW, task.id, 'The saved menu has tax.', reviewCommentRevision(seen), artifact))
      .resolves.toMatchObject({ status: 'recorded' })
    expect(ctx.projects.task(task.id)?.reviewComments).toEqual([expect.objectContaining({ anchor: artifact })])
    await expect(link()).resolves.toMatchObject({ status: 'Review', folderCriterionEvidence: [{
      runId, links: [{ line: 2, criterion: 'Include tax', path: 'menu.txt', sha256: artifact.sha256 }],
    }] })
    await expect(link()).rejects.toThrow('This review changed')
    const journal = await ctx.log.query({ eventPrefix: 'task.criterion_evidence', taskId: task.id })
    expect(journal.entries).toEqual([expect.objectContaining({ by: 'computer:node-studio/person:window',
      data: { runId, criterionLine: 2 } })])
    const recorded = ctx.projects.task(task.id)!
    const recordedRevision = criterionEvidenceRevision(recorded)!
    self.mockReturnValue(owner)
    const nextRun = 'criterion-evidence-2'
    ctx.projects.record(task.id, { attempt: { runId: nextRun, attemptId: task.id + ':2', runNumber: 2, agentId: cook.id },
      folderDeliveries: [...recorded.folderDeliveries!, { ...original, runId: nextRun, attempt: 2 }] })
    self.mockReturnValue(source)
    await expect(call(windowHost, LINK_FOLDER_CRITERION_EVIDENCE, task.id, recordedRevision, criterion, artifact)).rejects.toThrow('This review changed')
    expect(ctx.projects.task(task.id)?.folderCriterionEvidence).toEqual([{ runId, links: [expect.objectContaining({ line: 2 })] }])
  } finally {
    forward.mockRestore()
    list.mockRestore()
    self.mockRestore()
    linkGrants.delete(ctx.root)
  }
})

it('links only the owner-verified check, capture and diff of the current delivery', async () => {
  const owner = ctx.nodes.self()
  const source = { id: 'node-studio', name: 'Laptop' }
  const cook = ctx.bots.create({ name: 'Cook', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Menu', agentId: cook.id, acceptance: 'Include tax' })
  const folder = testCheckout(dataDir, join(dataDir, 'criterion-git-source'))
  writeFileSync(join(folder, 'menu.md'), 'Total includes tax')
  const runId = 'check-evidence-run'
  const attempt = { runId, attemptId: task.id + ':1', runNumber: 1, agentId: cook.id }
  const tree = await reviewedTree(folder)
  const working = ctx.projects.record(task.id, { attempt, status: 'In progress', worktree: folder })
  const proof = (await runChecks({ folder, full: true, recordExecution: true, expectedTree: tree, cache: new CheckCache(dataDir, owner.id), checks: [
    { label: 'Smoke check', command: 'node -e "process.exit(0)"' },
  ], onFinished: checkJournal(ctx.log, taskJournal(working)) }))[0]!
  const png = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001', 'hex')
  const image = await storeProofImage(dataDir, png)
  const screenshot = { status: 'passed' as const, at: Date.now(), label: 'Screenshot 1', image, tree,
    capture: { taskId: task.id, attemptId: attempt.attemptId, runId, runNumber: 1, computer: owner.id, shot: { size: '1x1', view: 'home' } } }
  const browserImage = await storeProofImage(dataDir, Buffer.concat([png, Buffer.from([1])]))
  const browser = { ...screenshot, image: browserImage, label: 'Browser after fix',
    capture: { taskId: task.id, attemptId: attempt.attemptId, runId, runNumber: 1, computer: owner.id, browserPhase: 'after' as const } }
  const counterfeit = { ...proof, executionReceipt: '12345678-1234-1234-1234-123456789012', tree }
  const past = { status: 'failed' as const, label: 'Earlier check', command: 'npm run earlier', at: 99, note: 'Earlier output' }
  const peer = { status: 'passed' as const, label: 'Peer run', command: 'npm run peer', at: Date.now(), tree, computer: 'Test peer' }
  ctx.log.write('info', 'check.finished', { ...taskJournal(working), data: {
    label: peer.label, command: peer.command, status: peer.status, tree, computer: peer.computer, proofSource: 'peer',
  } })
  const seen = ctx.projects.record(task.id, {
    status: 'Review', reviewTree: tree, result: 'Checks complete', editedAt: 100,
    proof: [past, peer, { ...proof, tree }, counterfeit, screenshot, browser],
  })
  const revision = reviewDeliveryRevision(seen)
  const criterion = { kind: 'criterion', line: 1, text: 'Include tax' }
  const self = vi.spyOn(ctx.nodes, 'self').mockReturnValue(source)
  const list = vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, state: 'online', url: 'http://studio.test', linkedAt: 0, queued: [] }])
  let permission: LinkPermission = { agents: [cook.id], projects: [project.id], may: ['see state'], givenAt: 0, givenBy: owner.id, completed: 0 }
  linkGrants.set(ctx.root, () => permission)
  const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, asking) => {
    expect(nodeId).toBe(owner.id)
    self.mockReturnValue(owner)
    try { return await call({ ...studio, asking }, method, ...args) }
    finally { self.mockReturnValue(source) }
  })
  const link = (artifact: ReviewArtifact, exact = revision) => call(windowHost, LINK_REVIEW_CRITERION_EVIDENCE, task.id, exact, criterion, artifact)
  try {
    expect(await call(windowHost, REVIEW_CHECKS, task.id, reviewChecksRevision(seen)))
      .toEqual(['historical', 'peer', 'verified', 'unverified', null, null])
    expect(ctx.projects.task(task.id)?.proof?.[0]).toEqual(past)
    const check = { kind: 'check', receipt: proof.executionReceipt! } as const
    expect(proof.status).toBe('passed')
    await expect(link(check)).rejects.toThrow('may not link review evidence')
    permission = { ...permission, may: ['see state', 'approve and merge'] }
    await expect(link({ kind: 'check', receipt: counterfeit.executionReceipt })).rejects.toThrow('could not verify this evidence')
    await expect(link(check)).resolves.toMatchObject({ reviewCriterionEvidence: [{ runId, attempt: 1,
      links: [{ line: 1, criterion: 'Include tax', artifact: check, label: 'Smoke check (passed)' }],
    }] })
    await link(check)
    expect(ctx.projects.task(task.id)?.reviewCriterionEvidence?.[0]?.links).toHaveLength(1)

    const file = join(dataDir, 'proof-images', image.name)
    const capture = { kind: 'capture', sha256: image.id } as const
    writeFileSync(file, Buffer.concat([png, Buffer.from('modified')]))
    await expect(link(capture)).rejects.toThrow('could not verify this evidence')
    writeFileSync(file, png)
    await expect(link(capture)).resolves.toMatchObject({ status: 'Review' })

    const browserCapture = { kind: 'capture', sha256: browserImage.id } as const
    await expect(link(browserCapture)).resolves.toMatchObject({ status: 'Review' })
    permission = { ...permission, may: ['see state'] }
    await expect(link(browserCapture)).rejects.toThrow('may not link review evidence')
    permission = { ...permission, may: ['see state', 'approve and merge'] }

    const changes = await call(windowHost, 'tasks.diff', task.id) as TaskDiff
    const snapshot = changes.versions?.find(version => version.reviewPatch !== undefined)
    const diff = { kind: 'diff', path: 'menu.md', sha256: snapshot!.reviewPatch!.id } as const
    writeFileSync(join(folder, 'menu.md'), 'Changed after Review opened')
    await expect(link(diff)).rejects.toThrow('could not verify this evidence')
    writeFileSync(join(folder, 'menu.md'), 'Total includes tax')
    await expect(link(diff)).resolves.toMatchObject({ status: 'Review' })
    const historical = ctx.projects.task(task.id)?.reviewCriterionEvidence
    expect(historical?.[0]?.links.map(link => link.artifact)).toEqual([check, capture, browserCapture, diff])

    self.mockReturnValue(owner)
    const edited = ctx.projects.record(task.id, { editedAt: proof.at + 1 })
    self.mockReturnValue(source)
    await expect(link(check, reviewDeliveryRevision(edited))).rejects.toThrow('could not verify this evidence')
    self.mockReturnValue(owner)
    const next = ctx.projects.record(task.id, { editedAt: proof.at, attempt: { ...attempt, attemptId: task.id + ':2', runId: 'next-run', runNumber: 2 } })
    self.mockReturnValue(source)
    await expect(link(check)).rejects.toThrow('This review changed')
    await expect(link(check, reviewDeliveryRevision(next))).rejects.toThrow('could not verify this evidence')
    expect((await call(windowHost, REVIEW_CHECKS, task.id, reviewChecksRevision(next)) as string[])[2]).toBe('historical')
    await expect(link(browserCapture, reviewDeliveryRevision(next))).rejects.toThrow('could not verify this evidence')
    expect(ctx.projects.task(task.id)?.reviewCriterionEvidence).toEqual(historical)

    const savedScreenshot = historical![0]!.links.find(entry => entry.label === 'Browser after fix')!
    expect(savedScreenshot.captureComputer).toBe(owner.id)
    self.mockReturnValue(owner)
    ctx.projects.record(task.id, { proof: [past] })
    self.mockReturnValue(source)
    const ref = { runId, revision, line: savedScreenshot.line, criterionHash: savedScreenshot.criterionHash, sha256: browserImage.id }
    const read = (target = ref, projectId = project.id) => call(windowHost, REVIEW_CRITERION_CAPTURE, task.id, projectId, target)
    permission = { ...permission, may: ['see state'] }
    const exactPng = Buffer.concat([png, Buffer.from([1])])
    await expect(read()).resolves.toBe(exactPng.toString('base64'))
    expect(forward).toHaveBeenLastCalledWith(owner.id, REVIEW_CRITERION_CAPTURE, [task.id, project.id, ref], { for: { kind: 'person' } })
    await expect(read({ ...ref, runId: next.attempt!.runId })).rejects.toThrow('unavailable')
    await expect(read({ ...ref, revision: reviewDeliveryRevision(next) })).rejects.toThrow('unavailable')
    await expect(read({ ...ref, line: 2 })).rejects.toThrow('unavailable')
    await expect(read({ ...ref, sha256: 'e'.repeat(64) })).rejects.toThrow('unavailable')
    await expect(read(ref, 'another-project')).rejects.toThrow('unavailable')
    permission = { ...permission, projects: [] }
    await expect(read()).rejects.toThrow('unavailable')
    permission = { ...permission, projects: [project.id] }
    forward.mockImplementationOnce(async (_node, method, args, asking) => {
      self.mockReturnValue(owner)
      const pending = call({ ...studio, asking }, method, ...args)
      permission = { ...permission, projects: [] }
      try { return await pending } finally { self.mockReturnValue(source) }
    })
    await expect(read()).rejects.toThrow('unavailable')
    permission = { ...permission, projects: [project.id] }
    forward.mockResolvedValueOnce(png.toString('base64'))
    await expect(read()).rejects.toThrow('unavailable')
    const remoteFile = join(dataDir, 'proof-images', browserImage.name)
    writeFileSync(remoteFile, png)
    await expect(read()).rejects.toThrow('unavailable')
    rmSync(remoteFile)
    await expect(read()).rejects.toThrow('unavailable')
  } finally {
    forward.mockRestore()
    list.mockRestore()
    self.mockRestore()
    linkGrants.delete(ctx.root)
  }
})

it('journals the applied high effort beside the runtime-reported model', async () => {
  const cook = await call(windowHost, 'bots.create', { name: 'Cook', role: '', runtime: 'thinking', model: 'configured', effort: 'high', instructions: '' }) as import('../src/shared/contract').Bot
  expect(ctx.bots.get(cook.id)?.effort).toBe('high')
  const backend: BotRuntime = {
    ...fake, id: 'thinking',
    status: async () => ({ ...await fake.status(), id: 'thinking', defaultModel: 'configured',
      modelCatalog: [{ slug: 'configured', displayName: 'Thinking', contextWindow: 10000, effortLevels: ['low', 'high'] }] }),
    async *chat(request) {
      expect(request.bot.effort).toBe('high')
      yield { type: 'identity', identity: { model: 'reported-model', effort: 'high' } }
      yield { type: 'text', delta: 'Done.' }
    },
  }
  ctx.effect(() => ctx.runtimes.add(backend))
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe', goal: '' })
  const task = await call(windowHost, 'tasks.create', { projectId: project.id, name: 'Write the menu', agentId: cook.id }) as Task
  await call(windowHost, 'tasks.start', task.id)
  await expect.poll(async () => (await ctx.log.query({ taskCode: task.code, eventPrefix: 'task.run_finished' })).entries.at(-1)?.data, { timeout: 5_000 })
    .toMatchObject({ model: 'reported-model', effort: 'high' })
  expect(ctx.projects.task(task.id)?.observedRuntime).toMatchObject({ model: 'reported-model', effort: 'high' })
  expect(ctx.bots.get(cook.id)?.observedRuntime).toMatchObject({ model: 'reported-model', effort: 'high' })
})


it('starts another review only for the delivery and round confirmed at this window', async () => {
  await ctx.plugin(Repair, { everyMs: 0 })
  const builder = ctx.bots.create({ name: 'Writer', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Delivery', agentId: builder.id })
  const first = ctx.projects.record(task.id, { status: 'Review', result: 'Delivery', reviewTree: 'snapshot',
    reviewRounds: 4, reviewNotice: 'Needs another review.' })
  const old = await reviewAgainRevision(first)
  const current = ctx.projects.record(task.id, { reviewRounds: 5 })
  const revision = await reviewAgainRevision(current)
  const legacy = JSON.stringify([project.id, current.ownerCounter ?? 0, reviewDeliveryRevision(current), current.updatedAt,
    current.reviewAttempt, current.reviewRounds, current.reviewRoundLimit, current.reviewedAt, null, null, null])
  await expect(call(windowHost, REVIEW_AGAIN_EXACT, task.id, legacy)).rejects.toThrow(REVIEW_AGAIN_CLIENT_UPDATE)
  await expect(call(windowHost, REVIEW_AGAIN_EXACT, task.id, old)).rejects.toThrow(REVIEW_AGAIN_CHANGED)
  expect(ctx.projects.task(task.id)?.reviewRounds).toBe(5)
  ctx.db.database.exec(`
    CREATE TEMP TRIGGER refuse_review_receipt BEFORE INSERT ON review_again_receipts
    BEGIN SELECT RAISE(ABORT, 'Review receipt write interrupted'); END;
  `)
  await expect(call(windowHost, REVIEW_AGAIN_EXACT, task.id, revision)).rejects.toThrow('Review receipt write interrupted')
  expect(ctx.projects.task(task.id)?.reviewRounds).toBe(5)
  ctx.db.database.exec('DROP TRIGGER refuse_review_receipt')
  ctx.db.database.exec(`
    CREATE TEMP TRIGGER refuse_review_reset BEFORE INSERT ON ops
    WHEN NEW.entity = 'task' AND NEW.field = 'reviewRounds'
    BEGIN SELECT RAISE(ABORT, 'Review reset interrupted'); END;
  `)
  await expect(call(windowHost, REVIEW_AGAIN_EXACT, task.id, revision)).rejects.toThrow('Review reset interrupted')
  expect(ctx.projects.task(task.id)?.reviewRounds).toBe(5)
  expect(ctx.db.database.prepare('SELECT COUNT(*) AS count FROM review_again_receipts').get()).toEqual({ count: 0 })
  ctx.db.database.exec('DROP TRIGGER refuse_review_reset')
  const receipt = await call(windowHost, REVIEW_AGAIN_EXACT, task.id, revision)
  expect(receipt).toEqual({ status: 'requested', at: expect.any(Number) })
  expect(ctx.projects.task(task.id)?.reviewRounds).toBeUndefined()
  await expect(call(windowHost, REVIEW_AGAIN_EXACT, task.id, revision)).resolves.toEqual(receipt)
  const waitingMerge = ctx.projects.record(task.id, { dispatchState: 'awaiting_merge', reviewRounds: 6 })
  await expect(call(windowHost, REVIEW_AGAIN_EXACT, task.id, await reviewAgainRevision(waitingMerge))).rejects.toThrow(REVIEW_AGAIN_CHANGED)
  expect(ctx.projects.task(task.id)).toMatchObject({ dispatchState: 'awaiting_merge', reviewRounds: 6 })
  expect((await ctx.log.query({ taskId: task.id, eventPrefix: 'review.asked_again' })).entries).toHaveLength(1)
})

it('keeps a replacement Review intact when a stale linked card or old owner cannot make the exact request', async () => {
  await ctx.plugin(Repair, { everyMs: 0 })
  const owner = ctx.nodes.self()
  const laptop = { id: 'node-studio', name: 'Laptop' }
  const builder = ctx.bots.create({ name: 'Writer', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Delivery', agentId: builder.id })
  const first = ctx.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewTree: 'first',
    reviewRounds: 4, reviewNotice: 'Needs another review.' })
  const current = ctx.projects.record(task.id, { result: 'Replacement delivery', reviewTree: 'replacement', reviewRounds: 4 })
  const self = vi.spyOn(ctx.nodes, 'self').mockReturnValue(laptop)
  const list = vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, state: 'online', url: 'https://owner.invalid', linkedAt: 0, queued: [] }])
  let legacy = false
  const sent: string[] = []
  const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, asking) => {
    expect(nodeId).toBe(owner.id)
    sent.push(method)
    if (legacy) throw new Error(`Unknown call ${method}.`)
    self.mockReturnValue(owner)
    try { return await call({ ...studio, asking }, method, ...args) }
    finally { self.mockReturnValue(laptop) }
  })
  let permission: LinkPermission = {
    projects: [project.id], agents: [builder.id], may: ['see state', 'approve and merge'], givenBy: owner.id, givenAt: 0, completed: 0,
  }
  linkGrants.set(ctx.root, () => permission)
  const retry = async (seen: Task) => call(windowHost, REVIEW_AGAIN_EXACT, task.id, await reviewAgainRevision(seen))
  try {
    await expect(retry(first)).rejects.toThrow(REVIEW_AGAIN_CHANGED)
    expect(ctx.projects.task(task.id)?.reviewRounds).toBe(4)
    legacy = true
    await expect(retry(current)).rejects.toThrow('Update Runtime on the computer that owns')
    expect(ctx.projects.task(task.id)?.reviewRounds).toBe(4)
    legacy = false
    permission = { ...permission, may: ['see state'] }
    await expect(retry(current)).rejects.toThrow()
    expect(ctx.projects.task(task.id)?.reviewRounds).toBe(4)
    permission = { ...permission, may: ['see state', 'approve and merge'] }
    const receipt = await retry(current)
    expect(receipt).toEqual({ status: 'requested', at: expect.any(Number) })
    expect(ctx.projects.task(task.id)?.reviewRounds).toBeUndefined()
    permission = { ...permission, may: ['see state'] }
    await expect(retry(current)).rejects.toThrow()
    permission = { ...permission, may: ['see state', 'approve and merge'] }
    await expect(retry(current)).resolves.toEqual(receipt)
    self.mockReturnValue(owner)
    try {
      await expect(call({ ...studio, peer: 'another-computer', asking: { for: { kind: 'person' } } }, REVIEW_AGAIN_EXACT,
        task.id, await reviewAgainRevision(current)))
        .rejects.toThrow(REVIEW_AGAIN_CHANGED)
    } finally { self.mockReturnValue(laptop) }
    expect(sent.every(method => method === REVIEW_AGAIN_EXACT)).toBe(true)
  } finally { forward.mockRestore(); self.mockRestore(); list.mockRestore() }
})

it.each(['result', 'folder'] as const)('rejects a changed %s when the two deliveries share a timestamp', async part => {
  await ctx.plugin(Repair, { everyMs: 0 })
  const builder = ctx.bots.create({ name: 'Writer', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Delivery check' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Delivery', agentId: builder.id })
  const folder = { runId: 'build-run', attempt: 1, copiedOn: ctx.nodes.self().id, omitted: 0,
    files: [{ path: 'deliverable.md', size: 35, sha256: 'a'.repeat(64), stored: true as const }] }
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const first = ctx.projects.record(task.id, { status: 'Review', result: 'Original Desk result', reviewRounds: 4,
      reviewNotice: 'Needs another review.', folderDeliveries: [folder] })
    const current = ctx.projects.record(task.id, part === 'result' ? { result: 'Replacement Desk result' }
      : { folderDeliveries: [{ ...folder, files: [{ ...folder.files[0]!, sha256: 'b'.repeat(64) }] }] })
    expect(current.updatedAt).toBe(first.updatedAt)
    expect(reviewDeliveryRevision(current)).toBe(reviewDeliveryRevision(first))
    const old = await reviewAgainRevision(first)
    const selected = await reviewAgainRevision(current)
    expect(selected).toMatch(/^review-again-v2:[a-f0-9]{64}$/)
    expect(selected).not.toBe(old)
    await expect(call(windowHost, REVIEW_AGAIN_EXACT, task.id, old)).rejects.toThrow(REVIEW_AGAIN_CHANGED)
    expect(ctx.projects.task(task.id)?.reviewRounds).toBe(4)
    await expect(call(windowHost, REVIEW_AGAIN_EXACT, task.id, selected)).resolves.toEqual({ status: 'requested', at: expect.any(Number) })
    expect(ctx.projects.task(task.id)?.reviewRounds).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

it('recovers a linked Stop after reopening and never stops the replacement from a stale replica', async () => {
  const owner = ctx.nodes.self()
  const laptop = { id: 'node-studio', name: 'Laptop' }
  const builder = ctx.bots.create({ name: 'Writer', role: '', runtime: 'fake', model: '', instructions: '' })
  const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Cafe' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Build menu', agentId: builder.id })
  let permission: LinkPermission = {
    projects: [project.id], agents: [builder.id], may: ['see state', 'assign tasks'], givenBy: owner.id, givenAt: 0, completed: 0,
  }
  let loseReply = false
  let legacyRefusal: string | undefined
  const sent: string[] = []
  const start = async () => {
    hold = new Promise(resolve => { release = resolve })
    ctx.work.start(task.id)
    await expect.poll(() => ctx.projects.task(task.id)?.dispatchState).toBe('working')
    return ctx.projects.task(task.id)!
  }
  const first = await start()
  const revision = buildStopRevision(first)!
  const exact = () => call(windowHost, STOP_EXACT_BUILD, task.id, revision)
  const link = () => {
    const current = ctx.projects.task.bind(ctx.projects)
    const self = vi.spyOn(ctx.nodes, 'self').mockReturnValue(laptop)
    const list = vi.spyOn(ctx.nodes, 'list').mockReturnValue([{ ...owner, state: 'online', url: 'https://owner.invalid', linkedAt: 0, queued: [] }])
    const replica = vi.spyOn(ctx.projects, 'task').mockImplementation((id, scope) =>
      id === task.id && self() === laptop ? first : current(id, scope))
    const forward = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (nodeId, method, args, asking) => {
      expect(nodeId).toBe(owner.id)
      sent.push(method)
      if (legacyRefusal !== undefined) throw new Error(legacyRefusal)
      self.mockReturnValue(owner)
      try {
        const reply = await call({ ...studio, asking }, method, ...args)
        if (loseReply) {
          await expect.poll(() => current(task.id)?.status).toBe('Backlog')
          throw new Error('Reply lost after Stop.')
        }
        return reply
      } finally { self.mockReturnValue(laptop) }
    })
    linkGrants.set(ctx.root, () => permission)
    return () => { forward.mockRestore(); replica.mockRestore(); self.mockRestore(); list.mockRestore() }
  }
  let unlink = link()
  try {
    for (const refusal of [`Unknown call ${STOP_EXACT_BUILD}.`, `This computer is not allowed to ${LINK_ACTIONS[5]} here.`]) {
      legacyRefusal = refusal
      await expect(exact()).rejects.toThrow('Update Runtime on the computer')
    }
    expect(sent).toEqual([STOP_EXACT_BUILD, STOP_EXACT_BUILD])
    legacyRefusal = undefined

    ctx.db.database.exec(`
      CREATE TEMP TRIGGER block_stop_receipt BEFORE INSERT ON local_build_stops
      BEGIN SELECT RAISE(ABORT, 'Receipt write interrupted'); END;
    `)
    await expect(exact()).rejects.toThrow('Receipt write interrupted')
    expect(ctx.work.states().find(run => run.taskId === task.id)?.runId).toBe(first.attempt?.runId)
    ctx.db.database.exec('DROP TRIGGER block_stop_receipt')
    loseReply = true
    await expect(exact()).rejects.toThrow('Reply lost after Stop.')
    await expect.poll(() => ctx.work.states()).toHaveLength(0)
    unlink()
    expect(ctx.projects.task(task.id)?.status).toBe('Backlog')
    expect((await steps(task)).filter(step => step.startsWith('task.stopped'))).toHaveLength(1)

    await ctx.fiber.dispose()
    await startRuntime()
    loseReply = false
    unlink = link()
    permission = { ...permission, may: ['see state'] }
    await expect(exact()).rejects.toThrow()
    permission = { ...permission, may: ['see state', 'assign tasks'], projects: ['another-project'] }
    await expect(exact()).rejects.toThrow()
    permission = { ...permission, projects: [project.id] }
    await expect(exact()).resolves.toEqual({ status: 'requested', runId: first.attempt?.runId })
    await expect(call(tablet, STOP_EXACT_BUILD, task.id, revision)).rejects.toThrow()
    unlink()
    const otherDesktop = { ...studio, peer: 'another-desktop', asking: { for: { kind: 'person' } } } as const
    await expect(call(otherDesktop, STOP_EXACT_BUILD, task.id, revision)).rejects.toThrow(BUILD_STOP_CHANGED)
    expect((await steps(task)).filter(step => step.startsWith('task.stopped'))).toHaveLength(1)

    const next = await start()
    expect(next.attempt?.runId).not.toBe(first.attempt?.runId)
    unlink = link()
    await expect(exact()).rejects.toThrow(BUILD_STOP_CHANGED)
    unlink()
    expect(ctx.projects.task(task.id)?.attempt?.runId).toBe(next.attempt?.runId)
    expect(ctx.work.states().find(run => run.taskId === task.id)?.runId).toBe(next.attempt?.runId)
    expect(sent.every(method => method === STOP_EXACT_BUILD)).toBe(true)
    await call(windowHost, 'tasks.stop', task.id)
    await expect.poll(() => ctx.work.states()).toHaveLength(0)
  } finally { unlink() }
})
