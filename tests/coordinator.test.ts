import { buildStopRevision, EXACT_BUILD_STOP_RECEIPT, STOP_EXACT_BUILD } from '../src/shared/build-stop'
import { WebSocket } from 'ws'
import { Repair } from '../src/main/core/repair'
import { Home } from '../src/main/core/home'
import { approvePending, linkComputers } from './link-fixture'
import { DISCARD_TASK_NOTE, EXACT_TASK_NOTE, PENDING_TASK_NOTE, SEND_TASK_NOTE_DRAFT, taskNoteRevision } from '../src/shared/task-note'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sparkyChatId } from '../src/shared/chats'
import { sparkyOf } from '../src/shared/setup'
import { AT_THE_WINDOW } from '../src/shared/initiator'
import { ROUTING_VERSION, type RouterStatus } from '../src/shared/routing'
import { COMMENT_ON_REVIEW, reviewCommentRevision } from '../src/shared/review-comments'
import { canReviewAgain, DISCARD_REVIEW_AGAIN, PENDING_REVIEW_AGAIN, RECOVER_REVIEW_AGAIN, REQUEST_REVIEW_AGAIN, REVIEW_AGAIN_CLIENT_UPDATE, REVIEW_AGAIN_EXACT, REVIEW_AGAIN_RECEIPT, reviewAgainRevision, reviewDeliveryRevision, SEND_BACK_REVIEW, type PendingReviewAgain, type ReviewAgainReceipt } from '../src/shared/review'
import { reviewCriteria, SEND_BACK_REVIEW_ANCHOR } from '../src/shared/review-feedback'
import { COORDINATOR_NO_LINK, createApi, NOT_FROM_A_DEVICE, ROUTER_FROM_OWN_COMPUTER } from '../src/main/api'
import { linkGrants } from '../src/main/link-permission'
import { LINK_ACTIONS } from '../src/shared/contract'
import { reviewAgainScope, saveReviewAgain } from '../src/main/core/pending-review-again'
import { Coordinator as CoordinatorClient } from '../src/coordinator/client'
import { callTool, tools } from '../src/coordinator/tools'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import type { EngineTurn } from '../src/main/core/engine'
import { Coordinator, readDecision } from '../src/main/core/coordinator'
import { fileBox } from '../src/main/core/file-box'
import { NodeLink } from '../src/main/core/node-link'
import { LINK_GUEST, LINK_NOT_HERE, Nodes } from '../src/main/core/nodes'
import { INTRODUCTION_WAITS } from '../src/main/core/link-requests'
import { OplogSync } from '../src/main/core/oplog-sync'
import { Orgs } from '../src/main/core/orgs'
import { Plans } from '../src/main/core/plan'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Scheduler } from '../src/main/core/scheduler'
import { Secrets } from '../src/main/core/secrets'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { Log } from '../src/main/core/log'
import { Knowledge } from '../src/main/core/knowledge'
import { settledBy } from '../src/shared/sparky-notes'
import { reviewPrompt, workContext } from '../src/main/core/work'
import { Work } from '../src/main/core/work'
import { RemoteAccess } from '../src/main/remote'
import { AutoUpdate } from '../src/main/core/auto-update'
import { projectWithCheckout, sharedData } from './shared-data'
import { freePort } from './free-port'

/**
 * Link two own computers the way the person does: each computer's window approves, once, the request the linking
 * computer left there; no coordinator or linked computer approves.
 */
async function linkOnceApproved<T>(link: () => Promise<T>, ...windows: RemoteAccess[]): Promise<T> {
  for (let tries = 0; ; tries += 1) {
    try {
      return await link()
    } catch (error) {
      if (tries >= 40) throw error
      for (const remote of windows) {
        for (const request of remote.linkRequests()) if (request.introducedBy !== undefined) remote.approveLink(request.id, '')
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
}

const folders: string[] = []
const machines: Array<{ ctx: Context; remote?: RemoteAccess }> = []
afterEach(async () => {
  for (const each of machines.splice(0)) {
    await each.remote?.dispose()
    await each.ctx.fiber.dispose()
  }
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
  vi.useRealTimers()
})

/** How each fake agent answers: by the agent's name, from the prompt. */
let answers: Record<string, (prompt: string) => string>
const asked: Array<{ agent: string; prompt: string }> = []

it('only lets the person at the window enable updates through a question', async () => {
  const { ctx } = await machine()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Updates' })
  const keep = vi.spyOn(ctx.nodes, 'keepLatest').mockImplementation(() => {})
  const id = ctx.coordinator.notify(project.id, 'Keep it updated?', { kind: 'keep-latest', label: 'Keep it updated', nodeId: ctx.nodes.self().id })
  for (const by of [{ kind: 'coordinator', name: 'program' }, { kind: 'person', device: 'phone' }, { kind: 'agent', agentId: 'agent' }] as const) {
    expect(() => ctx.coordinator.act(project.id, id, by)).toThrow(/own window/)
  }
  expect(keep).not.toHaveBeenCalled()
  ctx.coordinator.act(project.id, id, { kind: 'person' })
  expect(keep).toHaveBeenCalledWith(true)
  expect(ctx.coordinator.messages(project.id).find(message => message.id === id)?.ok).toBe(true)
  keep.mockRestore()
})

it('carries a window request to the named computer', async () => {
  const { ctx } = await machine()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Updates' })
  const keep = vi.spyOn(ctx.nodes, 'keepLatest').mockImplementation(() => {})
  const id = ctx.coordinator.notify(project.id, 'Keep it updated?', { kind: 'keep-latest', label: 'Keep it updated', nodeId: 'other' })
  ctx.coordinator.act(project.id, id, { kind: 'person' })
  expect(keep).not.toHaveBeenCalled()
  expect(ctx.oplog.get(`project:${project.id}`, 'coordination', id)).toMatchObject({ carry: true, ok: true })
  keep.mockRestore()
})

const apiHost = { pickFolder: async () => undefined, openExternal: async () => undefined }

it('queues a send-back for an away owner, reuses its request ID and reports a real refusal', async () => {
  const laptop = await machine()
  const studio = await machine(true)
  await studio.ctx.plugin(Log, { dataDir: folders.at(-1)! })
  studio.ctx.nodes.rename('Mac Studio')
  const owner = await linkComputers(laptop.ctx.nodes, studio.remote!)
  const project = studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Queued changes' })
  laptop.ctx.projects.adopt({ id: project.id, name: project.name })
  const task = studio.ctx.projects.createTask({ projectId: project.id, name: 'Repair the task', ownerNode: owner.id })
  const start = vi.spyOn(studio.ctx.work, 'start').mockImplementation(() => undefined)
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'))
  await laptop.ctx.oplogSync.sync(owner.id)
  const { handlers, dispose } = createApi(laptop.ctx, { ...apiHost, local: false, scope: 'coordinate', device: 'Helper' })
  const client = { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient
  const input = { project: project.id, task: task.code, note: 'Fix the labels.' }
  const send = (request_id?: string, note = input.note) => callTool(client, 'task_send_back', {
    ...input, note, ...(request_id === undefined ? {} : { request_id }),
  })
  try {
    await studio.remote!.stop()
    await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('offline'))
    await expect(callTool(client, 'task_start', { project: project.id, task: task.code })).resolves.toEqual({
      status: 'refused', reason: expect.stringContaining('Mac Studio is offline.'),
    })
    const queued = await send() as { request_id: string }
    expect(queued).toEqual({ status: 'queued', request_id: expect.any(String), message: 'Queued for Mac Studio, will be applied when it answers.' })
    await expect(send()).resolves.toEqual(queued)
    await expect(send(queued.request_id)).resolves.toEqual(queued)
    await expect(send(queued.request_id, 'Different input.')).rejects.toThrow('This request ID already belongs to another send-back.')
    expect(laptop.ctx.nodes.list()[0]?.taskChanges).toEqual([{ taskId: task.id }])
    expect(start).not.toHaveBeenCalled()

    await studio.remote!.start()
    await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.taskChanges).toBeUndefined(), { timeout: 4_000 })
    await expect(send(queued.request_id)).resolves.toBe('Sent back with your note.')
    expect(start).toHaveBeenCalledTimes(1)
    expect(studio.ctx.projects.task(task.id)?.sendBackNotes).toEqual([input.note])
    expect((await studio.ctx.log.query({ eventPrefix: 'task.sent_back', taskId: task.id })).entries).toEqual([
      expect.objectContaining({ ts: expect.any(String), data: { note: input.note, requestId: queued.request_id } }),
    ])

    vi.spyOn(studio.ctx.work, 'finishTaskEditing').mockRejectedValueOnce(new Error('Finish editing first.'))
    await expect(send(undefined, 'A different change.')).rejects.toThrow('Finish editing first.')
    expect(laptop.ctx.nodes.list()[0]?.taskChanges).toEqual([{ taskId: task.id, error: 'Finish editing first.' }])
    expect(studio.ctx.projects.task(task.id)?.sendBackNotes).toEqual([input.note])
    await studio.remote!.stop()
    await expect(send(queued.request_id)).resolves.toBe('Sent back with your note.')
  } finally { dispose() }
}, 15_000)

it('reconciles an exact send-back over the computer link after the sender board advances', async () => {
  const laptop = await machine()
  const studio = await machine(true)
  const owner = await linkComputers(laptop.ctx.nodes, studio.remote!)
  const project = studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Review receipts' })
  laptop.ctx.projects.adopt({ id: project.id, name: project.name })
  const task = studio.ctx.projects.createTask({ projectId: project.id, name: 'Review the menu', ownerNode: owner.id })
  studio.ctx.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewTree: 'first' })
  const start = vi.spyOn(studio.ctx.work, 'start').mockImplementation(() => undefined)
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'))
  await laptop.ctx.oplogSync.sync(owner.id)
  const api = createApi(laptop.ctx, { ...apiHost, local: true })
  try {
    const revision = reviewDeliveryRevision(laptop.ctx.projects.task(task.id)!)
    const send = (note: string) => api.handlers[SEND_BACK_REVIEW]!(task.id, note, revision)
    const receipt = await send('Fix the labels.')
    expect(receipt).toMatchObject({ status: 'recorded', noteId: expect.any(String), at: expect.any(Number) })
    studio.ctx.projects.record(task.id, { status: 'Review', result: 'Second delivery', reviewTree: 'second' })
    await laptop.ctx.oplogSync.sync(owner.id)
    expect(laptop.ctx.projects.task(task.id)?.reviewTree).toBe('second')
    await expect(send('Fix the labels.')).resolves.toEqual(receipt)
    await expect(send('Different feedback.')).rejects.toThrow('This delivery changed')
    expect(studio.ctx.projects.task(task.id)?.notes).toHaveLength(1)
    expect(start).toHaveBeenCalledOnce()
  } finally { api.dispose() }
})

async function linkedBuilderNote(steer: (message: string) => Promise<void>, loopback = false) {
  const replica = await machine()
  const replicaDir = folders.at(-1)!
  const studio = await machine(true, undefined, undefined, loopback)
  const ownerDir = folders.at(-1)!
  const owner = await linkComputers(replica.ctx.nodes, studio.remote!)
  const project = studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Notes to the current builder' })
  const folder = join(ownerDir, 'work')
  mkdirSync(folder)
  studio.ctx.projects.setFolder(project.id, folder)
  replica.ctx.projects.adopt({ id: project.id, name: project.name })
  const builder = studio.ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'linked-note-fixture', model: '',
    instructions: '', orgId: project.orgId })
  studio.ctx.effect(() => studio.ctx.runtimes.add({ ...fake, id: builder.runtime, worksInFolders: true,
    status: async () => ({ ...await fake.status(), id: builder.runtime }) }))

  let openTurn!: () => void
  const turnOpened = new Promise<void>(resolve => { openTurn = resolve })
  studio.ctx.provide('engine')
  studio.ctx.set('engine', {
    serves: () => true,
    async turn(turn: EngineTurn) {
      openTurn()
      if (!turn.signal.aborted) await new Promise<void>(resolve => turn.signal.addEventListener('abort', () => resolve(), { once: true }))
      return { outcome: { kind: 'completed' }, tools: [] }
    },
    async steer(_chatId: string, note: string, stillCurrent: () => boolean) {
      if (!stillCurrent()) return false
      await steer(note)
      return true
    },
  })
  const task = studio.ctx.projects.createTask({ projectId: project.id, name: 'Build fixture', agentId: builder.id, ownerNode: owner.id })
  studio.ctx.work.start(task.id)
  await turnOpened
  await vi.waitFor(() => expect(replica.ctx.nodes.list().find(node => node.id === owner.id)?.state).toBe('online'))
  expect(studio.remote!.status().devices.find(item => item.computer)?.encrypted).toBe(true)
  await replica.ctx.oplogSync.sync(owner.id)
  const revision = taskNoteRevision(replica.ctx.projects.task(task.id))!
  expect(revision).toEqual(expect.any(String))
  return { replica, replicaDir, studio, ownerDir, owner, task, revision }
}

it('recovers a linked builder note after losing its response and restarting the owner', async () => {
  const sent: string[] = []
  let recordSecondNote!: () => void
  let releaseReply!: () => void
  const secondNote = new Promise<void>(resolve => { recordSecondNote = resolve })
  const reply = new Promise<void>(resolve => { releaseReply = resolve })
  const { replica, studio, ownerDir, owner, task, revision } = await linkedBuilderNote(async note => {
    sent.push(note)
    if (sent.length === 2) { recordSecondNote(); await reply }
  })
  const window = createApi(replica.ctx, { ...apiHost, local: true })
  try {
    const send = (request: string, note = 'Use the blue version.') => window.handlers[EXACT_TASK_NOTE]!(task.id, note, revision, request)
    const firstRequest = randomUUID()
    const secondRequest = randomUUID()
    const first = await send(firstRequest)
    expect(first).toMatchObject({ status: 'recorded', noteId: expect.any(String) })

    const second = Promise.resolve(send(secondRequest))
    // Register the rejection before closing the real link under the outstanding request.
    const lost = expect(second).rejects.toThrow(/offline|lost|closed|disconnected|not connected/i)
    await secondNote
    const before = studio.ctx.projects.task(task.id)?.notes
    expect(before).toHaveLength(2)
    expect(before?.[1]).toMatchObject({ text: 'Use the blue version.', state: 'recorded' })
    expect(before?.[1]?.id).not.toBe(before?.[0]?.id)
    await studio.remote!.stop()
    releaseReply()
    await lost
    await vi.waitFor(() => expect(studio.ctx.projects.task(task.id)?.notes?.[1]?.state).toBe('delivered'))
    await studio.remote!.dispose()
    await studio.ctx.fiber.dispose()

    const reopened = await machine(true, ownerDir, studio.port)
    await vi.waitFor(() => expect(replica.ctx.nodes.list().find(node => node.id === owner.id)?.state).toBe('online'), { timeout: 5_000 })
    const recovered = { status: 'recorded', noteId: before![1]!.id, at: before![1]!.at }
    await expect(send(secondRequest)).resolves.toEqual(recovered)
    await expect(send(secondRequest)).resolves.toEqual(recovered)
    await expect(send(secondRequest, 'Different note.')).rejects.toThrow('belongs to another note')
    const previous = reopened.ctx.projects.task(task.id)!.attempt!
    reopened.ctx.projects.record(task.id, { status: 'In progress', dispatchState: 'working',
      attempt: { ...previous, runId: 'newer-run', attemptId: 'newer-attempt', runNumber: previous.runNumber + 1 } })
    await expect(send(randomUUID())).rejects.toThrow('This run changed')
    expect(reopened.ctx.projects.task(task.id)?.notes).toHaveLength(2)
    expect(sent).toEqual([expect.stringContaining('Use the blue version.'), expect.stringContaining('Use the blue version.')])
    const device = reopened.remote!.status().devices.find(item => item.computer)!
    reopened.remote!.setLinkPermission(device.id, { projects: 'all', agents: 'all', may: ['see state'] })
    await expect(send(secondRequest)).rejects.toThrow(/not allowed|may not|permission/i)
  } finally {
    releaseReply()
    window.dispose()
  }
}, 15_000)

it('restores a pending linked builder note after restarting the sender without resending it', async () => {
  const sent: string[] = []
  let recordNote!: () => void
  let releaseReply!: () => void
  const noteRecorded = new Promise<void>(resolve => { recordNote = resolve })
  const reply = new Promise<void>(resolve => { releaseReply = resolve })
  const { replica, replicaDir, studio, owner, task, revision } = await linkedBuilderNote(async note => {
    sent.push(note)
    recordNote()
    await reply
  })
  const draft = { requestId: randomUUID(), revision, note: 'Synthetic private builder instruction.' }
  const send = (api: ReturnType<typeof createApi>, value = draft) =>
    api.handlers[SEND_TASK_NOTE_DRAFT]!(task.id, value.note, value.revision, value.requestId)
  const window = createApi(replica.ctx, { ...apiHost, local: true })
  try {
    const lost = expect(send(window)).rejects.toThrow(/offline|lost|closed|disconnected|not connected/i)
    await noteRecorded
    const stored = readFileSync(join(replicaDir, 'secrets.json'), 'utf8')
    expect(stored).toContain('pending-task-note/')
    expect(stored).not.toContain(draft.note)
    await studio.remote!.stop()
    releaseReply()
    await lost
    await vi.waitFor(() => expect(studio.ctx.projects.task(task.id)?.notes?.[0]?.state).toBe('delivered'))
    window.dispose()
    await replica.ctx.fiber.dispose()
    const reopened = await machine(false, replicaDir)
    const newWindow = createApi(reopened.ctx, { ...apiHost, local: true })
    const phone = createApi(reopened.ctx, { ...apiHost, local: false, scope: 'act', device: 'Phone' })
    try {
      const pending = () => newWindow.handlers[PENDING_TASK_NOTE]!(task.id)
      await expect(pending()).resolves.toEqual(draft)
      expect(() => phone.handlers[PENDING_TASK_NOTE]!(task.id)).toThrow()
      await expect(send(newWindow, { ...draft, requestId: randomUUID() })).rejects.toThrow('Retry or discard the pending note')
      await newWindow.handlers[DISCARD_TASK_NOTE]!(task.id, randomUUID())
      await expect(pending()).resolves.toEqual(draft)
      const calls = vi.spyOn(reopened.ctx.nodes, 'call')
      await studio.remote!.start()
      await vi.waitFor(() => expect(reopened.ctx.nodes.list().find(node => node.id === owner.id)?.state).toBe('online'), { timeout: 5_000 })
      expect(calls.mock.calls.filter(([, method]) => method === EXACT_TASK_NOTE)).toHaveLength(0)
      expect(sent).toHaveLength(1)
      const originalTask = reopened.ctx.projects.task.bind(reopened.ctx.projects)
      const assignment = vi.spyOn(reopened.ctx.projects, 'task').mockImplementation(id => {
        const card = originalTask(id)
        return card?.id === task.id ? { ...card, ownerNode: 'replacement-node' } : card
      })
      try { await expect(send(newWindow)).rejects.toThrow('The computer running this task changed') }
      finally { assignment.mockRestore() }
      expect(calls.mock.calls.filter(([, method]) => method === EXACT_TASK_NOTE)).toHaveLength(0)
      await expect(pending()).resolves.toEqual(draft)
      const saved = studio.ctx.projects.task(task.id)!.notes![0]!
      await expect(send(newWindow)).resolves.toEqual({ status: 'recorded', noteId: saved.id, at: saved.at })
      expect(calls.mock.calls.filter(([, method]) => method === EXACT_TASK_NOTE)).toHaveLength(1)
      await expect(pending()).resolves.toBeUndefined()
      expect(sent).toHaveLength(1)

      await studio.remote!.stop()
      await vi.waitFor(() => expect(reopened.ctx.nodes.list().find(node => node.id === owner.id)?.state).toBe('offline'))
      const discarded = { ...draft, requestId: randomUUID(), note: 'A new unsent note.' }
      await expect(send(newWindow, discarded)).rejects.toThrow(/offline/i)
      await expect(pending()).resolves.toEqual(discarded)
      await newWindow.handlers[DISCARD_TASK_NOTE]!(task.id, discarded.requestId)
      await expect(pending()).resolves.toBeUndefined()
      expect(studio.ctx.projects.task(task.id)?.notes).toHaveLength(1)
      expect(sent).toHaveLength(1)
    } finally {
      phone.dispose()
      newWindow.dispose()
    }
  } finally {
    releaseReply()
    window.dispose()
  }
}, 15_000)

it('recovers a review comment receipt on the linked owner without changing work or bypassing revoked permission', async () => {
  const laptop = await machine()
  const studio = await machine(true)
  const owner = await linkComputers(laptop.ctx.nodes, studio.remote!)
  const project = studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Review comments' })
  laptop.ctx.projects.adopt({ id: project.id, name: project.name })
  const task = studio.ctx.projects.createTask({ projectId: project.id, name: 'Review the menu', acceptance: 'Include tax', ownerNode: owner.id })
  const original = studio.ctx.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewTree: 'first' })
  const start = vi.spyOn(studio.ctx.work, 'start')
  const sendBack = vi.spyOn(studio.ctx.work, 'sendBack')
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'))
  await laptop.ctx.oplogSync.sync(owner.id)
  const api = createApi(laptop.ctx, { ...apiHost, local: true })
  const through = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
  let loseReply = true
  const transport = vi.spyOn(laptop.ctx.nodes, 'call').mockImplementation(async (...args) => {
    const result = await through(...args)
    if (loseReply && args[1] === COMMENT_ON_REVIEW) throw new Error('Link lost its reply.')
    return result
  })
  try {
    const revision = reviewCommentRevision(laptop.ctx.projects.task(task.id)!)
    const anchor = { kind: 'criterion', line: 1, text: 'Include tax' }
    const comment = (message: string) => api.handlers[COMMENT_ON_REVIEW]!(task.id, message, revision, anchor)
    await expect(comment('The tax display is clear.')).rejects.toThrow('Link lost its reply.')
    loseReply = false
    const landed = studio.ctx.projects.task(task.id)!
    expect(landed.reviewComments).toEqual([expect.objectContaining({ text: 'The tax display is clear.', revision, anchor })])
    expect(landed).toMatchObject({ status: original.status, statusAt: original.statusAt, result: original.result, reviewTree: original.reviewTree })
    expect(landed.feedback).toBe(original.feedback)
    expect(landed.reviewAttempt).toBe(original.reviewAttempt)
    expect(landed.notes).toBeUndefined()
    expect(start).not.toHaveBeenCalled()
    expect(sendBack).not.toHaveBeenCalled()
    const saved = landed.reviewComments![0]!

    studio.ctx.projects.record(task.id, { status: 'Review', result: 'Second delivery', reviewTree: 'second' })
    await laptop.ctx.oplogSync.sync(owner.id)
    expect(laptop.ctx.projects.task(task.id)?.reviewComments).toEqual(landed.reviewComments)
    expect(laptop.ctx.projects.task(task.id)?.reviewTree).toBe('second')
    await expect(comment('The tax display is clear.')).resolves.toEqual({ status: 'recorded', noteId: saved.id, at: saved.at })
    expect(transport).toHaveBeenLastCalledWith(owner.id, COMMENT_ON_REVIEW,
      [task.id, 'The tax display is clear.', revision, anchor, true], expect.anything())
    await expect(comment('Different comment.')).rejects.toThrow('This delivery changed')

    const link = studio.remote!.status().devices.find(device => device.computer)!
    studio.remote!.setLinkPermission(link.id, { agents: 'all', projects: 'all', may: ['see state'] })
    await expect(comment('The tax display is clear.')).rejects.toThrow(/not allowed|may not|permission/i)
    expect(studio.ctx.projects.task(task.id)?.reviewComments).toHaveLength(1)
  } finally {
    transport.mockRestore()
    api.dispose()
  }
})

it('retains an anchored review send-back across sender restart and records it once on the owner', async () => {
  const laptop = await machine()
  const laptopDir = folders.at(-1)!
  const studio = await machine(true)
  const owner = await linkComputers(laptop.ctx.nodes, studio.remote!)
  const project = studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Offline review' })
  laptop.ctx.projects.adopt({ id: project.id, name: project.name })
  const task = studio.ctx.projects.createTask({ projectId: project.id, name: 'Review the menu', ownerNode: owner.id, acceptance: 'Show the labels' })
  studio.ctx.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewTree: 'first' })
  const start = vi.spyOn(studio.ctx.work, 'start').mockImplementation(() => undefined)
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'))
  await laptop.ctx.oplogSync.sync(owner.id)
  const api = createApi(laptop.ctx, { ...apiHost, local: true })
  const anchor = reviewCriteria(task.acceptance)[0]!
  const revision = reviewDeliveryRevision(laptop.ctx.projects.task(task.id)!)
  const args = [task.id, 'Fix the labels.', revision, anchor]
  try {
    await studio.remote!.stop()
    await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('offline'))
    const result = await api.handlers[SEND_BACK_REVIEW_ANCHOR]!(...args)
    expect(result).toMatchObject({ status: 'queued', id: expect.any(String) })
    await expect(api.handlers[SEND_BACK_REVIEW_ANCHOR]!(...args)).resolves.toEqual(result)
    expect(existsSync(join(laptopDir, 'nodes', owner.id, 'task-calls.json'))).toBe(false)
    expect(start).not.toHaveBeenCalled()
  } finally { api.dispose() }
  await laptop.ctx.fiber.dispose()

  const restarted = await machine(false, laptopDir)
  expect(restarted.ctx.nodes.list()[0]?.taskChanges).toEqual([{ taskId: task.id }])
  await studio.remote!.start()
  await vi.waitFor(() => expect(restarted.ctx.nodes.list()[0]?.taskChanges).toBeUndefined(), { timeout: 4_000 })
  expect(studio.ctx.projects.task(task.id)?.notes).toEqual([expect.objectContaining({
    kind: 'send-back', reviewRevision: revision, reviewAnchor: anchor,
  })])
  expect(start).toHaveBeenCalledOnce()
  const reopened = createApi(restarted.ctx, { ...apiHost, local: true })
  try {
    await expect(reopened.handlers[SEND_BACK_REVIEW_ANCHOR]!(...args)).resolves.toMatchObject({ status: 'recorded' })
    expect(start).toHaveBeenCalledOnce()
  } finally { reopened.dispose() }
}, 15_000)

it('replays an exact send-back on the same delivery after losing the owner response', async () => {
  const laptop = await machine()
  const studio = await machine(true)
  const owner = await linkComputers(laptop.ctx.nodes, studio.remote!)
  const project = studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Lost review receipt' })
  laptop.ctx.projects.adopt({ id: project.id, name: project.name })
  const task = studio.ctx.projects.createTask({ projectId: project.id, name: 'Review the menu', ownerNode: owner.id })
  studio.ctx.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewTree: 'first' })
  const start = vi.spyOn(studio.ctx.work, 'start').mockImplementation(() => undefined)
  let finishEdit!: () => void
  const edit = new Promise<void>(resolve => { finishEdit = resolve })
  const finish = vi.spyOn(studio.ctx.work, 'finishTaskEditing').mockReturnValueOnce(edit)
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'))
  await laptop.ctx.oplogSync.sync(owner.id)
  const api = createApi(laptop.ctx, { ...apiHost, local: true })
  try {
    const revision = reviewDeliveryRevision(laptop.ctx.projects.task(task.id)!)
    const sending = api.handlers[SEND_BACK_REVIEW]!(task.id, 'Fix the labels.', revision)
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce())
    await studio.remote!.stop()
    finishEdit()
    await vi.waitFor(() => expect(studio.ctx.projects.task(task.id)?.notes).toHaveLength(1))
    await expect(sending).resolves.toMatchObject({ status: 'queued' })
    await studio.remote!.start()
    await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.taskChanges).toBeUndefined(), { timeout: 4_000 })
    expect(studio.ctx.projects.task(task.id)?.notes).toHaveLength(1)
    expect(start).toHaveBeenCalledOnce()
    expect(finish).toHaveBeenCalledOnce()
  } finally {
    finishEdit()
    api.dispose()
  }
}, 15_000)

it.each(['changed delivery', 'older receiver'] as const)('refuses a queued exact send-back for a %s without applying it', async reason => {
  const laptop = await machine()
  const studio = await machine(true)
  const owner = await linkComputers(laptop.ctx.nodes, studio.remote!)
  const project = studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Offline review' })
  laptop.ctx.projects.adopt({ id: project.id, name: project.name })
  const task = studio.ctx.projects.createTask({ projectId: project.id, name: 'Review the menu', ownerNode: owner.id })
  studio.ctx.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewTree: 'first' })
  const start = vi.spyOn(studio.ctx.work, 'start').mockImplementation(() => undefined)
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'))
  await laptop.ctx.oplogSync.sync(owner.id)
  const api = createApi(laptop.ctx, { ...apiHost, local: true })
  const revision = reviewDeliveryRevision(laptop.ctx.projects.task(task.id)!)
  const support = vi.spyOn(NodeLink.prototype, 'supportsExactReviewSendBack', 'get')
  try {
    await studio.remote!.stop()
    await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('offline'))
    await expect(api.handlers[SEND_BACK_REVIEW]!(task.id, 'Fix the labels.', revision)).resolves.toMatchObject({ status: 'queued' })
    if (reason === 'older receiver') support.mockReturnValue(false)
    else studio.ctx.projects.record(task.id, { status: 'Review', result: 'Second delivery', reviewTree: 'second' })
    await studio.remote!.start()
    const error = reason === 'older receiver' ? 'before sending this exact review note' : 'This delivery changed'
    await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.taskChanges).toEqual([{ taskId: task.id, error: expect.stringContaining(error) }]), { timeout: 4_000 })
    expect(studio.ctx.projects.task(task.id)?.notes ?? []).toEqual([])
    expect(start).not.toHaveBeenCalled()
  } finally {
    support.mockRestore()
    api.dispose()
  }
}, 15_000)

it('reports a busy send-back as queued and survives a disconnect before its reply', async () => {
  const laptop = await machine()
  const studio = await machine(true)
  const owner = await linkComputers(laptop.ctx.nodes, studio.remote!)
  const project = studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Busy owner' })
  laptop.ctx.projects.adopt({ id: project.id, name: project.name })
  const task = studio.ctx.projects.createTask({ projectId: project.id, name: 'Repair the task', ownerNode: owner.id })
  const start = vi.spyOn(studio.ctx.work, 'start').mockImplementation(() => undefined)
  let edited!: () => void
  const editing = new Promise<void>(resolve => { edited = resolve })
  const finish = vi.spyOn(studio.ctx.work, 'finishTaskEditing').mockReturnValueOnce(editing)
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'))
  await laptop.ctx.oplogSync.sync(owner.id)
  const api = createApi(laptop.ctx, { ...apiHost, local: true })
  try {
    const submit = api.handlers['tasks.sendBack']!(task.id, 'Fix the labels.')
    await vi.waitFor(() => expect(finish).toHaveBeenCalledWith(task.id))
    expect(await submit).toMatchObject({ status: 'queued', id: expect.any(String) })
    await studio.remote!.stop()
    edited()
    await vi.waitFor(() => expect(studio.ctx.projects.task(task.id)?.sendBackNotes).toEqual(['Fix the labels.']))
    expect(laptop.ctx.nodes.list()[0]?.taskChanges).toHaveLength(1)

    await studio.remote!.start()
    await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.taskChanges).toBeUndefined(), { timeout: 4_000 })
    expect(start).toHaveBeenCalledTimes(1)
    expect(finish).toHaveBeenCalledTimes(1)
  } finally {
    edited()
    api.dispose()
  }
}, 15_000)

it('lists update switches, targets, wait reasons and failure output through a restricted link', async () => {
  const laptop = await machine()
  const studio = await machine(true)
  const address = 'http://127.0.0.1:' + studio.port
  const invite = studio.remote!.invite(address, { agents: [], projects: [], may: ['see state'] })
  const target = { version: '0.0.1004', latestBuild: 1029, updateTarget: '0123456' }
  studio.ctx.nodes.version = { ...target, keepLatest: false }
  const computer = await approvePending(laptop.ctx.nodes, studio.remote!, await laptop.ctx.nodes.link(invite.text, ''))
  const { handlers } = createApi(laptop.ctx, { ...apiHost, local: false, scope: 'coordinate' })
  const client = { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient
  const list = () => callTool(client, 'list_agents', {})
  const expectComputer = (fields: object) => vi.waitFor(async () => expect(await list()).toMatchObject({
    computers: expect.arrayContaining([expect.objectContaining({ id: computer.id, ...fields })]),
  }), { timeout: 3000 })
  await expectComputer({ version: 'v0.0.1004', keepLatest: false, updateTarget: '0123456', updateBuild: 1029, updateReason: 'switch off' })

  studio.ctx.nodes.version = { ...target, keepLatest: true, updateError: 'Update failed at npm ci\nlast install line' }
  studio.ctx.nodes.publishVersion()
  await expectComputer({ keepLatest: true, updateReason: 'last install failed', updateError: 'Update failed at npm ci\nlast install line' })
  for (const [updateWaitReason, updateReason] of [['settling', 'waiting for its turn'], ['merge check', 'busy']] as const) {
    studio.ctx.nodes.version = { ...target, keepLatest: true, updateWaitReason }
    studio.ctx.nodes.publishVersion()
    await expectComputer({ updateReason, updateWaitReason })
  }
})

it('checks device permission and refuses a linked update when work starts during fetch', async () => {
  const laptop = await machine(true)
  const tokenFile = join(folders.at(-1)!, 'coordinator.json')
  const studio = await machine(true)
  const dataDir = folders.at(-1)!
  const computer = (await linkComputers(laptop.ctx.nodes, studio.remote!)).id
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'), { timeout: 3000 })
  const relaunch = vi.fn()
  let head = '1234567'
  let workStartsDuringFetch = false
  let busy = false
  const target = '2345678'
  const run = vi.fn(async (_cwd: string, _command: string, args: string[]) => {
    if (args[0] === 'fetch' && workStartsDuringFetch) busy = true
    if (args[0] === 'branch') return 'main'
    if (args[0] === 'ls-remote') return `ref: refs/heads/main\tHEAD\n${target}\tHEAD`
    if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? head : args[1] === '--is-shallow-repository' ? 'true' : target
    return ''
  })
  const updater = studio.ctx.nodes.updater = new AutoUpdate({
    verifyRelease: async () => undefined,
    port: studio.port, recoveryLog: join(dataDir, 'recovery.log'), root: dataDir, version: head, enabled: false,
    busy: () => busy, blockingRuns: () => ['review TASK-10'], relaunch, changed: vi.fn(), run,
  })
  const client = new CoordinatorClient(laptop.port, tokenFile)
  const update = () => callTool(client, 'computer_update', { computer })
  try {
    await client.pair(laptop.remote!.pairAgent('coordinate').code, 'Update coordinator')
    const device = laptop.remote!.status().devices.find(each => each.name === 'Update coordinator')!
    const window = createApi(laptop.ctx, { ...apiHost, local: true, remote: laptop.remote }).handlers
    await expect(update()).rejects.toThrow('May update computers')
    await expect(client.call('remote.setUpdateComputers', [device.id, true])).rejects.toThrow(NOT_FROM_A_DEVICE)
    expect(run).not.toHaveBeenCalled()

    const settings = window['remote.setUpdateComputers']!(device.id, true)
    expect(settings).toMatchObject({ devices: expect.arrayContaining([expect.objectContaining({ id: device.id, updateComputers: true })]) })
    const reconnect = () => vi.waitFor(() => expect(laptop.remote!.status().devices.find(each => each.id === device.id)?.online).toBe(false))
    await reconnect()
    workStartsDuringFetch = true
    await expect(update()).resolves.toEqual({ answer: 'busy', reason: 'Waiting for review TASK-10.' })
    expect(run).toHaveBeenCalledWith(dataDir, 'git', ['fetch', 'origin'])
    run.mockClear()
    await expect(update()).resolves.toEqual({ answer: 'busy', reason: 'Waiting for review TASK-10.' })
    expect(run).not.toHaveBeenCalled()
    workStartsDuringFetch = busy = false
    await updater.workFinished()
    expect(updater.updating).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(relaunch).not.toHaveBeenCalled()

    head = target
    await expect(update()).resolves.toEqual({ answer: 'up-to-date' })
    window['remote.setScope']!(device.id, 'view')
    window['remote.setScope']!(device.id, 'coordinate')
    await reconnect()
    await expect(update()).rejects.toThrow('May update computers')
  } finally {
    client.close()
  }
})

it.each(['0.1.1233', '0.2.1234'])('reports an overview for coordinator build %s', async version => {
  const { ctx } = await machine()
  ctx.nodes.version = { version: '0.2.1234', latestBuild: 1240 }
  const handlers = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate' }).handlers
  const client = { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient
  const readAppToolNames = vi.fn(async () => ['overview', 'sparky_chat', 'sparky_confirm'])
  const result = await callTool(client, 'overview', {}, { version, toolNames: ['overview'], readAppToolNames }) as { summary: string }

  if (version === '0.1.1233') {
    expect(result.summary.split('\n').slice(0, 3)).toEqual([
      'The PerkOS app (v0.2.1234) is newer than this coordinator (v0.1.1233).',
      'This coordinator lacks sparky_chat, sparky_confirm.',
      'Restart the PerkOS coordinator connection to load the current tools.',
    ])
    expect(readAppToolNames).toHaveBeenCalledExactlyOnceWith('0.2.1234')
  } else {
    expect(result.summary).toMatch(/^Nothing reported needs your decision\./)
    expect(result.summary).not.toContain('Restart')
    expect(readAppToolNames).not.toHaveBeenCalled()
  }
})

it('refuses assignment and start without a checked project folder in the app and coordinator', async () => {
  const { ctx } = await machine()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Blank' })
  const computer = ctx.nodes.self().id
  const builder = ctx.bots.create({ ...agent, name: 'Builder' })
  const window = createApi(ctx, { ...apiHost, local: true }).handlers
  const handlers = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate' }).handlers
  const client = { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient
  const task = await window['tasks.create']!({ projectId: project.id, name: 'Unassigned', prompt: 'Work later' }) as { id: string }
  expect(ctx.projects.task(task.id)?.agentId).toBeUndefined()
  const assignment = { project: project.id, computer, agent: builder.id }
  const reason = 'has no folder for this project yet. Choose it in the project’s Folders.'
  await expect(callTool(client, 'task_create', { ...assignment, name: 'Refused', prompt: 'Work now' })).rejects.toThrow(reason)
  await expect(callTool(client, 'task_update', { ...assignment, task: task.id })).rejects.toThrow(reason)
  await expect(window['tasks.create']!({ projectId: project.id, name: 'Refused', agentId: builder.id })).rejects.toThrow(reason)
  await expect(window['tasks.update']!(task.id, { agentId: builder.id })).rejects.toThrow(reason)
  const assigned = ctx.projects.createTask({ projectId: project.id, name: 'Existing assignment', agentId: builder.id })
  await expect(window['tasks.buildWaits']!(project.id)).resolves.toMatchObject({
    [assigned.id]: { ownerNode: computer, notice: expect.stringContaining(reason) },
  })
  await expect(callTool(client, 'task_start', { project: project.id, task: assigned.id })).resolves.toEqual({
    status: 'refused', reason: expect.stringContaining(reason),
  })
  await expect(window['tasks.start']!(assigned.id)).rejects.toThrow(reason)
  expect(ctx.projects.task(assigned.id)).toMatchObject({ status: 'Backlog', waitNotice: expect.stringContaining(reason) })
  expect(ctx.work.states()).toEqual([])
})

it('reports a queued start for an undispatched task and a held start for a prerequisite', async () => {
  const { ctx } = await machine()
  const project = projectWithCheckout(ctx, folders.at(-1)!, { orgId: ctx.orgs.active(), name: 'Checkout' })
  const builder = ctx.bots.create({ ...agent, name: 'Builder' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Sent back', agentId: builder.id })
  const waiting = ctx.projects.createTask({ projectId: project.id, name: 'Wait for changes', agentId: builder.id, parents: [task.id] })
  ctx.projects.recordBuild(task.id, { status: 'In progress', dispatchState: null, reviewNotice: 'Sent back by the person.', sendBackNotes: [] })
  const { handlers, dispose } = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate', device: 'Helper' })
  const client = { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient
  try {
    await expect(callTool(client, 'task_start', { project: project.id, task: task.code })).resolves.toEqual({ status: 'queued' })
    expect(ctx.projects.task(task.id)).toMatchObject({
      status: 'In progress', dispatchState: 'queued', startedBy: 'coordinator:Helper',
    })
    await expect(callTool(client, 'task_start', { project: project.id, task: waiting.code })).resolves.toEqual({
      status: 'held', reason: `Waits for ${task.code}; it starts when that one is Done.`,
    })
  } finally { dispose() }
})

it('reports the start state from the linked computer that owns the task', async () => {
  const laptop = await machine()
  const studio = await machine(true)
  const owner = await linkComputers(laptop.ctx.nodes, studio.remote!)
  const project = projectWithCheckout(studio.ctx, folders.at(-1)!, { orgId: studio.ctx.orgs.active(), name: 'Linked checkout' })
  laptop.ctx.projects.adopt({ id: project.id, name: project.name })
  const builder = studio.ctx.bots.create({ ...agent, name: 'Builder' })
  const task = studio.ctx.projects.createTask({ projectId: project.id, name: 'Sent back', ownerNode: owner.id, agentId: builder.id })
  studio.ctx.projects.recordBuild(task.id, { status: 'In progress', dispatchState: null })
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'))
  await laptop.ctx.oplogSync.sync(owner.id)
  const { handlers, dispose } = createApi(laptop.ctx, { ...apiHost, local: false, scope: 'coordinate', device: 'Helper' })
  const window = createApi(laptop.ctx, { ...apiHost, local: true })
  const client = { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient
  let finishCheck!: (ready: boolean) => void
  const check = new Promise<boolean>(resolve => { finishCheck = resolve })
  const readiness = vi.spyOn(laptop.ctx.projects, 'computerFolderReadiness').mockReturnValueOnce(check)
  try {
    const start = () => callTool(client, 'task_start', { project: project.id, task: task.code })
    const reason = laptop.ctx.projects.folderWait(project.id, owner.id)
    const refused = expect(start()).resolves.toEqual({ status: 'refused', reason })
    await vi.waitFor(() => expect(readiness).toHaveBeenCalledOnce())
    const windowRefused = expect(window.handlers['tasks.start']!(task.id)).rejects.toThrow(reason)
    finishCheck(false)
    await Promise.all([refused, windowRefused])

    await expect(start()).resolves.toEqual({ status: 'queued' })
    expect(studio.ctx.projects.task(task.id)).toMatchObject({
      status: 'In progress', dispatchState: expect.stringMatching(/^(queued|working)$/), startedBy: `computer:${laptop.ctx.nodes.self().id}/coordinator:Helper`,
    })
  } finally {
    finishCheck(false)
    readiness.mockRestore()
    window.dispose()
    dispose()
  }
})

it('leaves agents and computers kept out of building off the team Sparky chooses from', async () => {
  const { ctx } = await machine()
  const claude = ctx.bots.create({ ...agent, name: 'Claude' })
  const codex = ctx.bots.create({ ...agent, name: 'Codex' })
  const project = projectWithCheckout(ctx, folders.at(-1)!, { orgId: ctx.orgs.active(), name: 'Kept out' })
  const self = ctx.nodes.self().id
  const names = () => ctx.coordinator.team(ctx.projects.project(project.id)!).roster.find(node => node.nodeId === self)?.agents.map(each => each.name)
  expect(names()).toEqual(expect.arrayContaining(['Claude', 'Codex']))

  ctx.projects.update(project.id, { excludedBuildAgents: [self + ':' + claude.id] })
  expect(names()).toContain('Codex')
  expect(names()).not.toContain('Claude')
  expect(codex.id).toBeDefined()

  ctx.projects.update(project.id, { excludedBuildAgents: [], excludedBuildNodes: [self] })
  expect(names()).toEqual([])
})

it('keeps a confirmed Sparky task with a suggested agent free to move, and a person\'s own choice fixed', async () => {
  const { ctx } = await machine()
  const codex = ctx.bots.create({ ...agent, name: 'Codex' })
  const project = projectWithCheckout(ctx, folders.at(-1)!, { orgId: ctx.orgs.active(), name: 'Suggested' })
  const app = createApi(ctx, { ...apiHost, local: true }).handlers
  const self = ctx.nodes.self().id
  const suggested = await app['tasks.create']!({ projectId: project.id, name: 'From Sparky', agentId: codex.id, ownerNode: self, pin: false }) as { id: string }
  expect(ctx.projects.task(suggested.id)?.pin).toBeUndefined()
  const chosen = await app['tasks.create']!({ projectId: project.id, name: 'From the person', agentId: codex.id, ownerNode: self }) as { id: string }
  expect(ctx.projects.task(chosen.id)?.pin).toEqual({ nodeId: self, agentId: codex.id })
})

it('refuses incompatible assignments from the app and task_update without changing the task', async () => {
  const { ctx } = await machine()
  const project = projectWithCheckout(ctx, folders.at(-1)!, { orgId: ctx.orgs.active(), name: 'Plugins' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Add a plugin' })
  const boardBefore = ctx.projects.board(project.id)
  const agent = ctx.bots.create({ name: 'Grok 1', role: 'builder', runtime: 'grok', model: '', instructions: '' })
  const notice = 'Grok works only in projects with Full access. This project uses Ask first. Choose a compatible agent or change the assigned agent’s runtime.'
  const app = createApi(ctx, { ...apiHost, local: true }).handlers
  const coordinator = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate' }).handlers
  const client = { call: async (method: string, args: unknown[]) => coordinator[method]!(...args) } as unknown as CoordinatorClient

  await expect(app['tasks.update']!(task.id, { agentId: agent.id })).rejects.toThrow(notice)
  await expect(app['tasks.create']!({ projectId: project.id, name: 'Another task', agentId: agent.id })).rejects.toThrow(notice)
  await expect(callTool(client, 'task_update', { project: project.id, task: task.code, agent: agent.id })).rejects.toThrow(notice)
  expect(ctx.projects.board(project.id)).toEqual(boardBefore)
  expect(ctx.projects.project(project.id)?.access ?? 'ask').toBe('ask')

  ctx.projects.setAccess(project.id, 'full')
  await expect(app['tasks.update']!(task.id, { agentId: agent.id })).resolves.toMatchObject({ agentId: agent.id })
})

it('refuses an assignment when a linked agent cannot build under its computer’s project access', async () => {
  const { ctx } = await machine()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Plugins' })
  ctx.projects.setAccess(project.id, 'full')
  const peer = { id: 'studio', name: 'Mac Studio', url: 'https://studio.test', state: 'online' as const, linkedAt: 0, queued: [] }
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
  vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_nodeId, method) =>
    method === 'projects.folderReady' ? true : undefined)
  vi.spyOn(ctx.roster, 'list').mockReturnValue([{
    nodeId: peer.id, name: peer.name, busy: 0,
    agents: [{ id: 'studio-grok', name: 'Grok 1', role: 'builder', runtime: 'grok', accessLevels: ['full'] }],
  }])
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Add a plugin' })
  const app = createApi(ctx, { ...apiHost, local: true }).handlers

  await expect(app['tasks.update']!(task.id, { agentId: 'studio-grok', ownerNode: peer.id }))
    .rejects.toThrow('Grok works only in projects with Full access. This project on Mac Studio uses Ask first.')
  expect(ctx.projects.task(task.id)?.agentId).toBeUndefined()
  expect(ctx.projects.project(project.id)?.access).toBe('full')
})

it.each([
  ['edit', 'Access check failed for editing files.'],
  ['run', 'Access check failed for running the project check.'],
] as const)('refuses manual assignments when %s is denied locally or on a linked computer', async (capability, notice) => {
  const { ctx } = await machine()
  const project = projectWithCheckout(ctx, folders.at(-1)!, { orgId: ctx.orgs.active(), name: 'Build access' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Unassigned' })
  const boardBefore = ctx.projects.board(project.id)
  const builder = ctx.bots.create({ ...agent, name: 'Claude', runtime: 'claude-code' })
  const app = createApi(ctx, { ...apiHost, local: true }).handlers
  const passed = { read: true, edit: true, run: true, commit: false, github: false }
  const check = { at: Date.now(), folderReady: true, passed: { ...passed, [capability]: false } }
  ctx.bots.saveAccessCheck(builder.id, check)
  await expect(app['tasks.update']!(task.id, { agentId: builder.id })).rejects.toThrow(notice)
  await expect(app['tasks.create']!({ projectId: project.id, name: 'Refused', agentId: builder.id })).rejects.toThrow(notice)
  expect(ctx.projects.board(project.id)).toEqual(boardBefore)
  ctx.bots.saveAccessCheck(builder.id, { ...check, passed })
  await expect(app['tasks.update']!(task.id, { agentId: builder.id })).resolves.toMatchObject({ agentId: builder.id })

  const peer = { id: 'mini', name: 'Mac mini', url: 'https://mini.test', state: 'online' as const, linkedAt: 0, queued: [] }
  const remote = { id: 'remote-claude', name: 'Claude', role: 'builder', runtime: 'claude-code', free: true }
  const status: RouterStatus = {
    version: ROUTING_VERSION, at: Date.now(), nodeId: peer.id, name: peer.name,
    stopped: false, updating: false, updatePending: false, takes: true, limit: 1, working: 0, queued: 0,
    builders: [{ ...remote, free: false, buildAccessNotice: notice }],
    projects: { [project.id]: { folder: true, held: false, builders: [] } },
  }
  vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
  const roster = vi.spyOn(ctx.roster, 'list').mockReturnValue([{ nodeId: peer.id, name: peer.name, busy: 0, agents: [remote] }])
  const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_nodeId, method) =>
    method === 'projects.folderReady' ? true : method === 'router.status' ? status : undefined)
  const assign = () => app['tasks.update']!(task.id, { agentId: remote.id, ownerNode: peer.id })
  await expect(assign()).rejects.toThrow(notice)
  expect(call).toHaveBeenCalledWith(peer.id, 'router.status', [], expect.anything())
  roster.mockReturnValue([{ nodeId: peer.id, name: peer.name, busy: 0, agents: [{ ...remote, accessCheck: check }] }])
  call.mockImplementation(async (_nodeId, method) => method === 'projects.folderReady')
  await expect(assign()).rejects.toThrow(notice)
  expect(ctx.projects.task(task.id)?.agentId).toBe(builder.id)

  status.builders = [remote]
  status.projects[project.id]!.builders = [remote.id]
  call.mockImplementation(async (_nodeId, method) => method === 'projects.folderReady' ? true : status)
  await expect(assign()).resolves.toMatchObject({ agentId: remote.id, ownerNode: peer.id })
})

it('lets a coordinator set, read and clear cross-project waits through the task API', async () => {
  const { ctx } = await machine()
  const orgId = ctx.orgs.active()
  const project = projectWithCheckout(ctx, folders.at(-1)!, { orgId, name: 'Admin console' }).id
  const apiProject = ctx.projects.create({ orgId, name: 'PerkOS API' }).id
  const dependency = ctx.projects.createTask({ projectId: apiProject, name: 'Build API', status: 'In progress' })
  const handlers = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate' }).handlers
  const call = vi.fn(async (method: string, args: unknown[] = []) => handlers[method]!(...args))
  const client = { call } as unknown as CoordinatorClient
  const draft = { project, name: 'Build console', prompt: 'Use the API', computer: ctx.nodes.self().id }
  const outsideWaits = [`PerkOS API ${dependency.code} (In progress)`]

  const created = await callTool(client, 'task_create', { ...draft, outsideWaits: [`${apiProject}/${dependency.code}`] })
  expect(created).toMatchObject({ outsideWaits })
  expect(call).toHaveBeenCalledWith('tasks.create', [expect.objectContaining({
    outsideWaits: [{ projectId: apiProject, task: dependency.code }],
  })])
  const task = (created as { id: string }).id
  await expect(callTool(client, 'board', { project })).resolves.toMatchObject([{ id: task, outsideWaits }])
  await expect(callTool(client, 'task_update', { project, task, outsideWaits: ['missing-slash'] }))
    .rejects.toThrow('Write a wait for another project as <project id>/<task code>.')
  for (const invalid of [null, [{ projectId: apiProject, task: '' }], [{ projectId: apiProject, task: 'x'.repeat(201) }],
    Array.from({ length: 21 }, () => ({ projectId: apiProject, task: dependency.id }))]) {
    expect(() => handlers['tasks.update']!(task, { outsideWaits: invalid }, project))
      .toThrow('outsideWaits must be a list of { projectId, task }.')
  }
  await expect(callTool(client, 'task_update', { project, task, outsideWaits: [] })).resolves.not.toHaveProperty('outsideWaits')
  expect(call).toHaveBeenCalledWith('tasks.update', [task, { outsideWaits: [] }, project])
  const [cleared] = await callTool(client, 'board', { project }) as unknown[]
  expect(cleared).not.toHaveProperty('outsideWaits')
  await expect(callTool(client, 'task_update', { project, task, outsideWaits: [`${apiProject}/${dependency.id}`] }))
    .resolves.toMatchObject({ outsideWaits })
})

it('lets a coordinator replace or clear the allowed files explicitly', async () => {
  const { ctx } = await machine()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Checkout' }).id
  const task = ctx.projects.createTask({ projectId: project, name: 'Fix checkout', files: ['src/old.ts'] })
  const handlers = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate' }).handlers
  const client = { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient
  const reference = { project, task: task.code }
  const files = ['src/checkout.ts', 'tests/checkout.test.ts']

  await callTool(client, 'task_update', { ...reference, prompt: 'Update src/cart.ts', files: ['./src/checkout.ts', 'tests/checkout.test.ts'] })
  expect(ctx.projects.task(task.id)?.files).toEqual(files)
  for (const path of ['../outside.ts', '/tmp/outside.ts', 'src/../../outside.ts', 'C:/outside.ts']) {
    await expect(callTool(client, 'task_update', { ...reference, files: [path] })).rejects.toThrow('project-relative paths')
  }
  expect(ctx.projects.task(task.id)?.files).toEqual(files)

  await callTool(client, 'task_update', { ...reference, files: [] })
  expect(ctx.projects.task(task.id)?.files).toBeUndefined()
})

it('refreshes the allowed files from the edited task text and preserves them on other updates', async () => {
  const { ctx } = await machine()
  const { id: project, folder } = projectWithCheckout(ctx, folders.at(-1)!, { orgId: ctx.orgs.active(), name: 'Checkout' })
  mkdirSync(join(folder!, 'src'))
  mkdirSync(join(folder!, 'tests'))
  const task = ctx.projects.createTask({
    projectId: project, name: 'Fix checkout', prompt: 'Update src/old.ts',
    acceptance: 'Run tests/checkout.test.ts.', files: ['src/old.ts'],
  })
  const handlers = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate' }).handlers
  const client = { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient
  const reference = { project, task: task.code }

  await callTool(client, 'task_update', { ...reference, priority: 'High' })
  expect(ctx.projects.task(task.id)?.files).toEqual(['src/old.ts'])

  await callTool(client, 'task_update', { ...reference, prompt: 'Update `src/checkout.ts` and src/cart.ts using `node/event`.' })
  expect(ctx.projects.task(task.id)?.files).toEqual(['src/checkout.ts', 'src/cart.ts', 'tests/checkout.test.ts'])

  await callTool(client, 'task_update', { ...reference, prompt: 'Describe the fix', acceptance: '' })
  expect(ctx.projects.task(task.id)?.files).toBeUndefined()
})

it('sets the allowed files from the text of a task created by a coordinator', async () => {
  const { ctx } = await machine()
  const { id: project, folder } = projectWithCheckout(ctx, folders.at(-1)!, { orgId: ctx.orgs.active(), name: 'Checkout' })
  for (const directory of ['src', 'docs', 'scripts', 'tests', 'node']) mkdirSync(join(folder!, directory))
  for (const path of ['package.json', 'scripts/update-checkout']) writeFileSync(join(folder!, path), '')
  const handlers = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate' }).handlers
  const client = { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient

  const created = await callTool(client, 'task_create', {
    project, name: 'Update package.json', computer: ctx.nodes.self().id,
    prompt: 'Edit `./src/checkout.ts`, `docs/Checkout setup.md` and scripts/update-checkout. See https://example.com/docs/setup.md and node/event for context.',
    acceptance: 'Cover `cart.submit` and `node/event` in `tests/checkout.test.ts` for src/checkout.ts. Omit `../outside/Other checkout.md` and `unknown/new.ts`.',
  }) as { id: string }

  expect(ctx.projects.task(created.id)?.files).toEqual([
    'package.json', 'src/checkout.ts', 'docs/Checkout setup.md', 'scripts/update-checkout', 'tests/checkout.test.ts',
  ])
})

it('requires agent-management permission and starts a review pass after creating a local reviewer', async () => {
  const { ctx } = await machine()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Reviews' })
  const review = vi.spyOn(ctx.work, 'reviewTasks').mockResolvedValue(undefined)
  const agent = { name: 'Reviewer', role: 'Reviewer' as const, runtime: 'ollama', model: 'default', orgId: project.orgId }
  const id = ctx.coordinator.notify(project.id, 'Add a reviewer?', {
    kind: 'add-reviewer', label: 'Add this reviewer', nodeId: ctx.nodes.self().id, agent,
  })
  const denied = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate' }).handlers
  expect(() => denied['coordination.act']?.(project.id, id)).toThrow(/allowed to manage agents/)
  expect(ctx.bots.list().find(bot => bot.role === 'Reviewer')).toBeUndefined()
  const allowed = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate', manageAgents: true }).handlers
  await allowed['coordination.act']?.(project.id, id)
  expect(ctx.bots.list()).toContainEqual(expect.objectContaining(agent))
  expect(review).toHaveBeenCalled()
  expect(ctx.coordinator.messages(project.id).find(message => message.id === id)?.ok).toBe(true)
})

it('keeps linking and router permission off until this computer’s window saves it for that device', async () => {
  const { ctx, remote, port } = await machine(true)
  const pair = async (name: string): Promise<void> => {
    const code = remote!.pair().pairing?.code
    const response = await fetch(`http://127.0.0.1:${port}/pair`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name }),
    })
    expect(response.status).toBe(200)
    const { deviceId } = await response.json() as { deviceId: string }
    remote!.setScope(deviceId, 'coordinate')
  }
  await pair('Helper')
  await pair('Planner')
  const window = createApi(ctx, { ...apiHost, local: true, remote }).handlers
  const listed = (): Array<{ id: string; name: string; linkRouter?: boolean }> =>
    (window['remote.status']!() as { devices: Array<{ id: string; name: string; linkRouter?: boolean }> }).devices
  const device = (name: string) => listed().find(each => each.name === name)
  expect(device('Helper')?.linkRouter).toBeUndefined()
  expect(device('Planner')?.linkRouter).toBeUndefined()

  const helper = device('Helper')!
  const paired = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate', deviceId: helper.id }).handlers
  expect(() => paired['remote.setLinkRouter']!(helper.id, true)).toThrow(NOT_FROM_A_DEVICE)
  expect(device('Helper')?.linkRouter).toBeUndefined()
  expect(device('Planner')?.linkRouter).toBeUndefined()

  expect(window['remote.setLinkRouter']!(helper.id, true)).toMatchObject({
    devices: expect.arrayContaining([
      expect.objectContaining({ id: helper.id, name: 'Helper', linkRouter: true }),
      expect.objectContaining({ name: 'Planner' }),
    ]),
  })
  expect(device('Helper')?.linkRouter).toBe(true)
  expect(device('Planner')?.linkRouter).toBeUndefined()

  window['remote.setLinkRouter']!(helper.id, false)
  expect(device('Helper')?.linkRouter).toBeUndefined()
  window['remote.setLinkRouter']!(helper.id, true)
  window['remote.setScope']!(helper.id, 'act')
  expect(device('Helper')?.linkRouter).toBeUndefined()
  window['remote.setScope']!(helper.id, 'coordinate')
  expect(device('Helper')?.linkRouter).toBeUndefined()
  window['remote.setScope']!(helper.id, 'view')
  expect(() => window['remote.setLinkRouter']!(helper.id, true)).toThrow('Only a device that coordinates')
  expect(device('Helper')?.linkRouter).toBeUndefined()
  expect(device('Planner')?.linkRouter).toBeUndefined()
})

it('changes the proposed reviewer’s model and runtime in place', async () => {
  const { ctx } = await machine()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Reviews' })
  const reader = ctx.bots.create({ name: 'Reader', role: 'Reviewer', runtime: 'fake', model: 'old', instructions: 'Keep these instructions.' })
  const id = ctx.coordinator.notify(project.id, 'Switch Reader?', {
    kind: 'add-reviewer', label: 'Add this reviewer', nodeId: ctx.nodes.self().id,
    agent: { id: reader.id, name: reader.name, role: 'Reviewer', runtime: 'builtin', model: 'default', orgId: project.orgId },
  })
  const window = createApi(ctx, { ...apiHost, local: true }).handlers
  await window['coordination.act']?.(project.id, id)
  expect(ctx.bots.list().filter(bot => bot.role === 'Reviewer')).toEqual([
    expect.objectContaining({ id: reader.id, runtime: 'builtin', model: 'default', instructions: reader.instructions }),
  ])
})

it('adds the reviewer in the linked computer’s business, once even if the question is pressed twice', async () => {
  const studio = await machine(true)
  const laptop = await machine()
  const node = await linkComputers(laptop.ctx.nodes, studio.remote!)
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'), { timeout: 3000 })
  const project = studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Reviews' })
  laptop.ctx.projects.adopt({ id: project.id, name: project.name })
  const agent = { name: 'Reviewer', role: 'Reviewer' as const, runtime: 'builtin', model: 'default', orgId: project.orgId }
  const id = studio.ctx.coordinator.notify(project.id, 'Add a reviewer?', {
    kind: 'add-reviewer', label: 'Add this reviewer', nodeId: node.id, agent,
  })
  await laptop.ctx.oplogSync.sync(node.id)
  const window = createApi(laptop.ctx, { ...apiHost, local: true }).handlers
  await Promise.all([window['coordination.act']?.(project.id, id), window['coordination.act']?.(project.id, id)])
  expect(laptop.ctx.bots.list().find(bot => bot.role === 'Reviewer')).toBeUndefined()
  expect(studio.ctx.bots.list().filter(bot => bot.role === 'Reviewer')).toEqual([expect.objectContaining(agent)])
  expect(laptop.ctx.coordinator.messages(project.id).find(message => message.id === id)?.ok).toBe(true)
}, 20_000)

const fake: BotRuntime = {
  id: 'fake',
  status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat(request) {
    const prompt = request.messages.at(-1)?.content ?? ''
    asked.push({ agent: request.bot.name, prompt })
    const answer = answers[request.bot.name]?.(prompt) ?? 'Done.'
    if (answer.startsWith('throw:')) throw new Error(answer.slice('throw:'.length))
    yield { type: 'text', delta: answer }
  },
}


async function machine(serve = false, existingDataDir?: string, existingPort?: number, loopback = false): Promise<{ ctx: Context; remote?: RemoteAccess; port: number }> {
  const dataDir = existingDataDir ?? mkdtempSync(join(tmpdir(), 'perkos-lead-'))
  if (existingDataDir === undefined) folders.push(dataDir)
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Nodes, { dataDir, link: { retryMinMs: 40, retryMaxMs: 150, silenceMs: 2000 } })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Work, { builderSpacingMs: 0, github: async () => { throw new Error('Fake GitHub: unexpected call') }, dataDir })
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  await ctx.plugin(Plans)
  await ctx.plugin(Scheduler)
  await ctx.plugin(OplogSync)
  ctx.effect(() => ctx.runtimes.add(fake))
  const sparky = ctx.bots.list().find(bot => bot.name === 'Sparky')
  if (sparky !== undefined) ctx.bots.update(sparky.id, { ...sparky, runtime: 'fake' })
  const made: { ctx: Context; remote?: RemoteAccess; port: number } = { ctx, port: existingPort ?? await freePort() }
  if (serve) {
    made.remote = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port: made.port })
    if (loopback) await made.remote.setReach('local')
    await made.remote.enable()
  }
  machines.push(made)
  return made
}

const agent = { role: 'developer', runtime: 'fake', model: '', instructions: '' }

it.each(['coordinate', 'view'] as const)('returns only Open notes through the coordinator knowledge tools with %s access', async permission => {
  const { ctx, remote, port } = await machine(true)
  const dataDir = folders.at(-1)!
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Launch' })
  const scope = `project:${project.id}`
  const open = ctx.knowledge.write(scope, { title: 'Launch hours', body: 'The launch doors open at six.' })
  const privateNote = ctx.knowledge.write(scope, { title: 'Launch venue', body: 'The launch is at Willow Hall.' })
  const trusted = ctx.knowledge.write(scope, { title: 'Launch crew', body: 'The launch has two attendants.' })
  const rule = ctx.knowledge.write(scope, { category: 'Rules', title: 'Launch checklist', body: 'Review the launch checklist.' })
  const client = new CoordinatorClient(port, join(dataDir, 'coordinator.json'))
  try {
    await client.pair(remote!.pairAgent(permission).code, 'Knowledge helper')
    await client.connect()
    const search = () => callTool(client, 'knowledge_search', { project: project.id, query: 'launch' })
    expect(await search()).toEqual(expect.arrayContaining([expect.objectContaining({ id: privateNote.id })]))
    for (const note of [privateNote, rule]) ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
    ctx.knowledge.setPrivacy({ kind: 'note', id: trusted.id }, 'trusted')
    expect(await search()).toEqual([expect.objectContaining({ id: open.id })])
    expect(await client.call('knowledge.notes', [scope])).toEqual([expect.objectContaining({ id: open.id })])
    await expect(client.call('knowledge.read', [scope, privateNote.id])).rejects.toThrow(/note is gone/)
    expect(await client.call('knowledge.export', [scope])).not.toContain('Willow Hall')
    expect(await callTool(client, 'learning', { project: project.id })).toEqual([])
    expect(ctx.knowledge.read(scope, privateNote.id).body).toContain('Willow Hall')

    ctx.knowledge.setPrivacy({ kind: 'scope', id: 'business:' + project.orgId }, 'private')
    expect(await search()).toEqual([])

    const linked = await machine(true)
    await linked.ctx.plugin(Knowledge, { dir: join(folders.at(-1)!, 'knowledge') })
    const computer = await linkComputers(ctx.nodes, linked.remote!)
    await vi.waitFor(() => expect(ctx.nodes.list().find(node => node.id === computer.id)?.state).toBe('online'), { timeout: 3000 })
    const global = linked.ctx.knowledge.write('global', { title: 'Linked launch details', body: 'The launch is at Willow Hall.' })
    const linkedNotes = () => client.call('nodes.call', [computer.id, 'knowledge.notes', ['global']])
    expect(await linkedNotes()).toEqual([expect.objectContaining({ id: global.id })])
    linked.ctx.knowledge.setPrivacy({ kind: 'note', id: global.id }, 'private')
    expect(await linkedNotes()).toEqual([])
  } finally {
    client.close()
  }
})

it.each([
  { rules: true, lessons: true },
  { rules: true, lessons: false },
  { rules: false, lessons: true },
  { rules: false, lessons: false },
  { rules: true, lessons: true, labelled: true },
])('filters project guidance in both repair prompts ($rules rules, $lessons lessons, labelled=$labelled)', async ({ rules, lessons, labelled }) => {
  const { ctx } = await machine()
  await ctx.plugin(Knowledge, { dir: join(folders.at(-1)!, 'knowledge') })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Repair guidance' })
  const rule = 'Run the type check before handing in.'
  const lesson = 'Initialize the cache before reading from it.'
  const scope = `project:${project.id}`
  if (rules) ctx.knowledge.write(scope, { title: 'Type check', body: rule, category: 'Rules' })
  if (lessons) ctx.knowledge.addLesson(project.id, { text: lesson, evidence: ['TASK-1'] })
  if (labelled) ctx.knowledge.setPrivacy({ kind: 'scope', id: scope }, 'private')
  const task = ctx.projects.createTask({ projectId: project.id, name: 'Fix', ownerNode: ctx.nodes.self().id })
  ctx.projects.record(task.id, { status: 'Review', reviewRounds: 2 })
  const prompts: string[] = []
  ctx.runtimes.add({
    ...fake,
    id: 'repair-guidance',
    chatOnly: true,
    status: async () => ({ ...await fake.status(), id: 'repair-guidance', routeClass: 'local' }),
    route: async model => ({
      id: 'repair-guidance', label: 'Repair guidance', routeClass: 'free', model, baseURL: 'http://127.0.0.1', apiKey: '',
      contextWindow: 32_000, maxTokens: 4_000,
    }),
    async *chat(request) {
      prompts.push(request.messages.at(-1)!.content)
      yield { type: 'text', delta: '{"action":"continue"}' }
    },
  })
  ctx.bots.update(ctx.bots.list().find(bot => bot.name === 'Sparky')!.id, { runtime: 'repair-guidance' })

  await ctx.coordinator.rethink(task.id, 'Second reviewer note.')
  await ctx.coordinator.splitOversized(project, ctx.projects.task(task.id)!, 'Too large.', undefined, new AbortController().signal)

  expect(prompts).toHaveLength(2)
  for (const prompt of prompts) {
    if (rules && !labelled) expect(prompt).toContain(`Project rules\n### Rules · Type check\n${rule}`)
    else expect(prompt).not.toContain('Project rules')
    if (lessons && !labelled) expect(prompt).toContain(`Lessons from this project\n\n${lesson}`)
    else expect(prompt).not.toContain('Lessons from this project')
    expect(prompt.includes('Follow them unless the task says otherwise.')).toBe((rules || lessons) && !labelled)
  }
})

it.each([
  { file: '  PACKAGE.JSON  ', waitsForSecond: true },
  { file: 'tsconfig.node.json', waitsForSecond: false },
])('schedules the third part of an oversized task with file "$file"', async ({ file, waitsForSecond }) => {
  const { ctx } = await machine()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Split scheduling' })
  const task = ctx.projects.createTask({
    projectId: project.id, name: 'Original', prompt: 'First change. Second change. Third change.',
    acceptance: 'Tests pass.', ownerNode: ctx.nodes.self().id,
  })
  ctx.projects.record(task.id, { status: 'In progress', worktree: process.cwd() })
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { name: 'First', prompt: 'First change.', acceptance: 'Tests pass.', files: ['tsconfig.web.json'] },
    { name: 'Second', prompt: 'Second change.', acceptance: 'Tests pass.', files: ['package.json'] },
    { name: 'Third', prompt: 'Third change.', acceptance: 'Tests pass.', files: [file] },
  ], note: 'Three changes.' }))

  expect(await ctx.coordinator.splitOversized(project, ctx.projects.task(task.id)!, 'Too large.', undefined,
    new AbortController().signal)).toContain('Sparky split the task:')
  const parts = ctx.projects.board(project.id)
  const second = parts.find(part => part.name === 'Second')!
  const third = parts.find(part => part.name === 'Third')!
  expect(second.parents).toEqual([task.id])
  expect(third.parents).toEqual(waitsForSecond ? [task.id, second.id] : [task.id])
  if (waitsForSecond) {
    expect(ctx.coordinator.messages(project.id)).toContainEqual(expect.objectContaining({
      to: 'person', answer: expect.stringContaining(`${third.code} also waits for ${second.code}.`),
    }))
  }
})

it('orders split parts that share a file after two reviewer send-backs', async () => {
  const { ctx } = await machine()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Split scheduling' })
  const task = ctx.projects.createTask({
    projectId: project.id, name: 'Original', prompt: 'First change. Second change. Third change.',
    acceptance: 'Tests pass.', ownerNode: ctx.nodes.self().id,
  })
  ctx.projects.record(task.id, { status: 'Review', reviewRounds: 2, worktree: process.cwd() })
  for (const [index, note] of ['First reviewer note', 'Second reviewer note'].entries()) {
    const review = {
      id: 'split-review-' + index, projectId: project.id, taskId: task.id, round: index + 1,
      agentId: 'reviewer', agentName: 'Reviewer', nodeId: ctx.nodes.self().id, nodeName: 'Local',
      source: 'source', prompt: 'Review', createdAt: Date.now() + index, state: 'queued' as const, note: '',
    }
    ctx.projects.createReview(review)
    ctx.projects.recordReview(review, { state: 'sent back', note, finishedAt: Date.now() + index })
  }
  vi.spyOn(ctx.work, 'consult').mockResolvedValue(JSON.stringify({ action: 'split', tasks: [
    { name: 'First', prompt: 'First change.', acceptance: 'Tests pass.', files: ['tsconfig.web.json'] },
    { name: 'Second', prompt: 'Second change.', acceptance: 'Tests pass.', files: ['package.json'] },
    { name: 'Third', prompt: 'Third change.', acceptance: 'Tests pass.', files: ['  PACKAGE.JSON  '] },
  ], note: 'Three changes.' }))
  vi.spyOn(ctx.work, 'sendBack').mockImplementation(() => undefined)

  expect(await ctx.coordinator.rethink(task.id, 'Second reviewer note')).toBe(true)
  const parts = ctx.projects.board(project.id)
  const second = parts.find(part => part.name === 'Second')!
  const third = parts.find(part => part.name === 'Third')!
  expect(second.parents).toEqual([task.id])
  expect(third.parents).toEqual([task.id, second.id])
  expect(ctx.coordinator.messages(project.id)).toContainEqual(expect.objectContaining({
    to: 'person', answer: expect.stringContaining(`${third.code} also waits for ${second.code}.`),
  }))
})

describe('Sparky\'s decision about a failing task', () => {
  it('reads a reassignment or a question, and nothing else', () => {
    expect(readDecision('Sure: {"action":"reassign","agent":"Codex","computer":"Mac Studio","note":"Codex knows the API."}')).toEqual({ action: 'reassign', agent: 'Codex', computer: 'Mac Studio', note: 'Codex knows the API.' })
    expect(readDecision('{"action":"ask","question":"Which payment provider?"}')).toEqual({ action: 'ask', question: 'Which payment provider?' })
    expect(readDecision('{"action":"reassign"}')).toBeUndefined()
    expect(readDecision('I would retry.')).toBeUndefined()
  })
})

describe('the lead of a project', () => {
  async function escalationPair(routingAuthorized = false) {
    const builder = (await machine()).ctx
    const backup = (await machine()).ctx
    const project = builder.projects.create({ orgId: builder.orgs.active(), name: 'Shared build' })
    const builderNode = builder.nodes.self().id
    const backupNode = backup.nodes.self().id
    backup.projects.adopt(project, routingAuthorized ? builderNode : undefined)
    const scope = `project:${project.id}`
    if (routingAuthorized) {
      linkGrants.set(backup.root, nodeId => nodeId === builderNode ? {
        agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Test project owner',
      } : undefined)
      builder.oplog.write(scope, 'project', project.id, { routingOrder: [backupNode] }, 'window')
    }
    const sync = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
    sync(builder, backup)
    sync(backup, builder)
    vi.spyOn(builder.nodes, 'reachable').mockImplementation(() => new Set([backupNode]))
    vi.spyOn(backup.nodes, 'reachable').mockImplementation(() => new Set([builderNode]))
    return { builder, backup, project, scope, sync }
  }

  function addSettledMessages(ctx: Context, scope: string): void {
    const now = Date.now()
    ctx.oplog.writeBatch(scope, Array.from({ length: 51 }, (_, index) => ({
      entity: 'coordination', id: `settled-${index}`, fields: { kind: 'question', to: 'person', text: 'Settled', ok: true, ts: now + index + 1 },
    })))
  }

  it.each(['missing', 'expired', 'offline'])('lets a project peer decide when the lead is %s', async lead => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { builder, backup, project, scope, sync } = await escalationPair(true)
    if (lead !== 'missing') {
      builder.oplog.write(scope, 'lead', project.id, { holder: 'away', until: Date.now() + (lead === 'expired' ? -1 : 60_000) })
    }
    const agent = backup.bots.create({ name: 'Other builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
    await backup.roster.announce()
    const consult = vi.spyOn(backup.work, 'consult').mockResolvedValue('{"action":"reassign","agent":"Other builder","note":"Try a different runner."}')
    vi.spyOn(backup.projects, 'computerFolderReady').mockResolvedValue(true)
    const origin = vi.spyOn(builder.work, 'consult')
    const task = builder.projects.createTask({ projectId: project.id, name: 'Fix dispatch', ownerNode: builder.nodes.self().id })
    builder.projects.record(task.id, { dispatchState: 'failed', failures: 2, error: 'The runner stopped.' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(builder.coordinator.messages(project.id)).toEqual([expect.objectContaining({ kind: 'escalation', to: 'lead', taskId: task.id })])
    expect(builder.coordinator.messages(project.id)[0]?.leadDeadline).toBeNull()

    sync(builder, backup)
    await backup.coordinator.decide()
    sync(backup, builder)

    expect(consult).toHaveBeenCalledOnce()
    expect(origin).not.toHaveBeenCalled()
    expect(builder.projects.task(task.id)).toMatchObject({ agentId: agent.id, ownerNode: backup.nodes.self().id })
    expect(builder.coordinator.messages(project.id)).toEqual([expect.objectContaining({ kind: 'escalation', taskId: task.id, ok: true, answer: expect.stringContaining('Try a different runner.') })])
    expect(builder.coordinator.lead(project.id)?.holder).toBe(lead === 'offline' ? 'away' : undefined)
  })

  it('leaves an escalation open when an available backup lacks authenticated routing authority', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { builder, backup, project, scope, sync } = await escalationPair()
    const agent = backup.bots.create({ name: 'Other builder', role: 'developer', runtime: 'fake', model: '', instructions: '' })
    await backup.roster.announce()
    const consult = vi.spyOn(backup.work, 'consult').mockResolvedValue('{"action":"reassign","agent":"Other builder","note":"Try a different runner."}')
    vi.spyOn(backup.projects, 'computerFolderReady').mockResolvedValue(true)
    const ownerNode = builder.nodes.self().id
    const task = builder.projects.createTask({ projectId: project.id, name: 'Fix dispatch', ownerNode })
    builder.projects.record(task.id, { dispatchState: 'failed', failures: 2, error: 'The runner stopped.' })
    await vi.advanceTimersByTimeAsync(2_000)

    sync(builder, backup)
    const before = backup.oplog.vector(scope)
    await backup.coordinator.decide()
    expect(consult).toHaveBeenCalledOnce()
    expect(backup.oplog.vector(scope)).toEqual(before)
    sync(backup, builder)

    for (const each of [backup, builder]) {
      expect(each.projects.task(task.id)).toMatchObject({ ownerNode, dispatchState: 'failed', failures: 2 })
      expect(each.projects.task(task.id)?.agentId).not.toBe(agent.id)
      const [escalation] = each.coordinator.messages(project.id)
      expect(escalation).toMatchObject({ kind: 'escalation', to: 'lead', taskId: task.id })
      expect(escalation?.ok).toBeUndefined()
      expect(escalation?.answer).toBeUndefined()
    }
  })

  it('hands an open escalation to the person if the lead disconnects and the backup cannot answer', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { builder, backup, project, scope, sync } = await escalationPair()
    const builderNode = builder.nodes.self().id
    const backupNode = backup.nodes.self().id
    vi.spyOn(builder.nodes, 'reachable').mockImplementation(() => new Set([backupNode, 'lead']))
    const reachable = vi.spyOn(backup.nodes, 'reachable').mockImplementation(() => new Set([builderNode, 'lead']))
    const consult = vi.spyOn(backup.work, 'consult').mockRejectedValue(new Error('Sparky is unavailable.'))
    builder.oplog.write(scope, 'lead', project.id, { holder: 'lead', until: Date.now() + 60 * 60_000 })
    const task = builder.projects.createTask({ projectId: project.id, name: 'Fix dispatch', ownerNode: builderNode })
    builder.projects.record(task.id, { dispatchState: 'failed', failures: 2, error: 'The runner stopped.' })
    await vi.advanceTimersByTimeAsync(2_000)
    sync(builder, backup)
    await backup.coordinator.decide()
    const escalation = backup.coordinator.messages(project.id)[0]!
    expect(escalation).toMatchObject({ to: 'lead', leadDeadline: expect.any(Number) })
    expect(consult).not.toHaveBeenCalled()

    reachable.mockImplementation(() => new Set([builderNode]))
    backup.emit('nodes/changed', backup.nodes.list())
    await backup.coordinator.decide()
    expect(consult).toHaveBeenCalledOnce()
    expect(backup.coordinator.messages(project.id)).toEqual([expect.objectContaining({ id: escalation.id, to: 'person', text: escalation.text })])
  })

  it('wakes at ten minutes, shows the stop, and hands off despite a late lead reply', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { builder, backup, project, scope, sync } = await escalationPair()
    await backup.plugin(SparkyDesk, { dataDir: folders.at(-1)! })
    let reply!: (answer: string) => void
    const waiting = new Promise<string>(resolve => { reply = resolve })
    const lead = vi.spyOn(builder.work, 'consult').mockReturnValue(waiting)
    const consult = vi.spyOn(backup.work, 'consult').mockResolvedValue('{"action":"ask","question":"Which runner should we use?"}')
    const stopCards = () => backup.sparkyDesk.history(project.id).filter(message => message.id?.startsWith('task-stop-'))
    try {
      builder.coordinator.take(project.id)
      const task = builder.projects.createTask({ projectId: project.id, name: 'Fix dispatch', ownerNode: builder.nodes.self().id })
      builder.projects.record(task.id, { dispatchState: 'failed', failures: 2, error: 'The runner stopped.' })
      addSettledMessages(builder, scope)
      await vi.advanceTimersByTimeAsync(2_000)
      sync(builder, backup)
      const escalation = backup.coordinator.messages(project.id).at(-1)!
      expect(escalation.leadDeadline).toBe(escalation.ts + 10 * 60_000)

      await vi.advanceTimersByTimeAsync(escalation.leadDeadline! - Date.now() - 1)
      expect(lead).toHaveBeenCalledOnce()
      expect(consult).not.toHaveBeenCalled()
      expect(stopCards()).toHaveLength(0)

      await vi.advanceTimersByTimeAsync(1)
      await backup.coordinator.decide()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(consult).toHaveBeenCalledOnce()
      expect(stopCards()).toEqual([expect.objectContaining({ content: expect.stringContaining('The runner stopped.') })])
      expect(backup.oplog.get(scope, 'coordination', escalation.id)).toMatchObject({ ok: true, answer: 'Sparky asked you about it.' })
      expect(backup.coordinator.messages(project.id).filter(message => message.taskId === task.id)).toEqual([
        expect.objectContaining({ kind: 'question', to: 'person', from: backup.nodes.self().id, taskId: task.id, text: 'Which runner should we use?' }),
      ])

      reply('{"action":"ask","question":"Late answer from the lead"}')
      await builder.coordinator.decide()
      expect(builder.coordinator.messages(project.id).filter(message => message.taskId === task.id)).toEqual([expect.objectContaining({ id: escalation.id, leadDeadline: null })])
      sync(backup, builder)
      expect(builder.coordinator.messages(project.id).filter(message => message.taskId === task.id && message.kind === 'question')).toHaveLength(1)
      expect(builder.coordinator.lead(project.id)).toEqual(backup.coordinator.lead(project.id))
    } finally {
      reply('')
      vi.useRealTimers()
    }
  })

  it('keeps an old open question available to the settling loop beyond the newest 50 messages', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const { ctx } = await machine()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Long history' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Finish setup' })
    const question = ctx.coordinator.ask(task, 'Which setup should we use?')
    const scope = `project:${project.id}`
    addSettledMessages(ctx, scope)
    const messages = ctx.coordinator.messages(project.id)
    expect(messages).toHaveLength(51)
    expect(messages.at(-1)).toMatchObject({ id: question, text: 'Which setup should we use?' })
    expect(messages.some(message => message.id === 'settled-0')).toBe(false)

    ctx.projects.record(task.id, { status: 'Done' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(ctx.oplog.get(scope, 'coordination', question)).toMatchObject({ ok: true, answer: expect.stringContaining('is done') })
    expect(ctx.coordinator.messages(project.id)).toHaveLength(50)
  })

  it('sends a failing task to the person when nobody leads, and to the lead, who gives it to another agent, once it does', async () => {
    const { ctx } = await machine()
    const claude = ctx.bots.create({ ...agent, name: 'Claude' })
    const codex = ctx.bots.create({ ...agent, name: 'Codex', role: 'backend developer' })
    const project = projectWithCheckout(ctx, folders.at(-1)!, { orgId: ctx.orgs.active(), name: 'Cafe site' })
    answers = { Claude: () => 'throw:The model is down.', Sparky: () => '{"action":"reassign","agent":"Codex","computer":"","note":"Codex knows the booking code."}', Codex: () => 'Booking API added.' }

    // Nobody leads: the person hears about it.
    const first = ctx.projects.createTask({ projectId: project.id, name: 'Add the booking API', agentId: claude.id })
    ctx.projects.setAutoRun(project.id, true)
    await expect.poll(() => ctx.coordinator.messages(project.id).length, { timeout: 5000 }).toBe(1)
    expect(ctx.coordinator.messages(project.id)[0]).toMatchObject({ kind: 'escalation', to: 'person', taskId: first.id, text: expect.stringContaining('The model is down.') })

    // This computer leads now (as when it plans): the next failure goes to the lead, whose Sparky hands it to Codex.
    expect(ctx.coordinator.take(project.id).holder).toBe(ctx.nodes.self().id)
    const second = ctx.projects.createTask({ projectId: project.id, name: 'Send the confirmation email', agentId: claude.id, pin: true })
    await expect.poll(() => ctx.projects.task(second.id)?.agentId, { timeout: 8000 }).toBe(codex.id)
    const escalation = ctx.coordinator.messages(project.id).find(each => each.taskId === second.id)
    expect(escalation).toMatchObject({ to: 'lead', ok: true })
    expect(escalation?.answer).toMatch(/^Sparky gave Send the confirmation email to Codex on .+: Codex knows the booking code\.$/)
    expect(asked.find(each => each.agent === 'Sparky')?.prompt).toContain('Last error: The model is down.')
    // Given to Codex, it starts fresh there and the scheduler takes it.
    await expect.poll(() => ctx.projects.task(second.id)?.status, { timeout: 5000 }).toBe('Review')
    expect(ctx.projects.task(second.id)).toMatchObject({ agentName: 'Codex', result: 'Booking API added.' })
    expect(ctx.projects.task(second.id)?.failures).toBeUndefined()
    expect(ctx.projects.task(second.id)?.pin).toBeUndefined()
  }, 15_000)

  it('asks the person when only they can unblock a task, and the person settles it', async () => {
    const { ctx } = await machine()
    const claude = ctx.bots.create({ ...agent, name: 'Claude' })
    const project = projectWithCheckout(ctx, folders.at(-1)!, { orgId: ctx.orgs.active(), name: 'Cafe site' })
    answers = { Claude: () => 'throw:No payment key.', Sparky: () => '{"action":"ask","question":"Which payment provider should bookings use?"}' }
    ctx.coordinator.take(project.id)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Take deposits', agentId: claude.id })
    ctx.projects.setAutoRun(project.id, true)
    await expect.poll(() => ctx.coordinator.messages(project.id).some(each => each.kind === 'question'), { timeout: 8000 }).toBe(true)
    const question = ctx.coordinator.messages(project.id).find(each => each.kind === 'question')
    expect(question).toMatchObject({ to: 'person', taskId: task.id, text: 'Which payment provider should bookings use?' })
    expect(ctx.coordinator.messages(project.id).find(each => each.kind === 'escalation')).toMatchObject({ ok: true, answer: 'Sparky asked you about it.' })
    // It stays with the person: nothing escalates again for the same failures.
    expect(ctx.coordinator.messages(project.id).filter(each => each.kind === 'escalation')).toHaveLength(1)
    ctx.coordinator.done(project.id, question?.id ?? '')
    expect(ctx.coordinator.messages(project.id).find(each => each.id === question?.id)?.ok).toBe(true)
  })

  it('has the lead plan when another computer asks for a plan and can reach it', async () => {
    const studio = await machine(true)
    const laptop = await machine()
    const node = await linkComputers(laptop.ctx.nodes, studio.remote!)
    for (let i = 0; i < 200 && laptop.ctx.nodes.list()[0]?.state !== 'online'; i++) await new Promise(resolve => setTimeout(resolve, 15))
    const project = laptop.ctx.projects.create({ orgId: laptop.ctx.orgs.active(), name: 'Cafe site' })
    studio.ctx.projects.adopt({ id: project.id, name: project.name })
    answers = { Sparky: prompt => (prompt.includes('Plan the work') ? '{"tasks":[{"key":"a","name":"Design the booking page"}]}' : 'Done.') }
    // The studio leads the project; its lead reaches the laptop.
    studio.ctx.coordinator.take(project.id)
    await laptop.ctx.oplogSync.sync(node.id)
    expect(laptop.ctx.coordinator.lead(project.id)?.holder).toBe(studio.ctx.nodes.self().id)
    expect(laptop.ctx.coordinator.route(project.id)).toBe(node.id)

    const before = asked.length
    const window = createApi(laptop.ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }).handlers
    const through = vi.spyOn(laptop.ctx.nodes, 'call')
    const plan = await window['plans.draft']?.(project.id, 'Design the booking flow.') as { id: string; byName: string }
    expect(plan.byName).toBe(studio.ctx.nodes.self().name)
    // The lead is told the person at this computer's window asked for it.
    expect(through).toHaveBeenCalledWith(node.id, 'plans.draft', [project.id, 'Design the booking flow.'], AT_THE_WINDOW)
    through.mockRestore()
    // One Sparky planned it, the lead's.
    expect(asked.slice(before).filter(each => each.agent === 'Sparky')).toHaveLength(1)
    // What the person asked here reaches the lead's Sparky.
    expect(asked.slice(before).find(each => each.agent === 'Sparky')?.prompt).toContain('Design the booking flow.')
    await laptop.ctx.oplogSync.sync(node.id)
    expect(laptop.ctx.plans.get(project.id)?.id).toBe(plan.id)
    expect(studio.ctx.coordinator.lead(project.id)?.holder).toBe(studio.ctx.nodes.self().id)
  }, 20_000)
})

describe('project rules', () => {
  it.each([true, false])('posts an overflow notice once only when rules do not fit (%s)', async overflow => {
    const { ctx } = await machine()
    await ctx.plugin(Knowledge, { dir: join(folders.at(-1)!, 'knowledge') })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Rule budget' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Check output' })
    const scope = `project:${project.id}`
    const body = 'Check the output. '.repeat(overflow ? 54 : 1)
    for (const title of ['Alpha', 'Beta']) ctx.knowledge.write(scope, { title, body, category: 'Rules' })
    expect(ctx.knowledge.rulesWithOverflow(project.id).omitted).toBe(0)

    const rule = 'Verify every result before handing it in. '.repeat(4).trim()
    const id = ctx.coordinator.ask(task, rule, { kind: 'accept-rule', label: 'Accept', rule })
    ctx.coordinator.act(project.id, id)
    ctx.coordinator.act(project.id, id)

    expect(ctx.knowledge.ruleNotes(project.id)[0]?.body.trim()).toBe(rule)
    expect(ctx.chats.history(sparkyChatId(project.id)).map(message => message.content)).toEqual(overflow
      ? ['1 older rules no longer fit in what agents are sent. Open Knowledge, Rules, and merge or delete some.']
      : [])
  })

  it.each([
    { learnAlone: undefined, distinct: true, accepted: true },
    { learnAlone: undefined, distinct: false, accepted: false },
    { learnAlone: false, distinct: true, accepted: false },
  ])('accepts repeated rules only with three different tasks and learning on ($learnAlone, $distinct)', async ({ learnAlone, distinct, accepted }) => {
    const { ctx } = await machine()
    await ctx.plugin(Knowledge, { dir: join(folders.at(-1)!, 'knowledge') })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Learning rules' })
    if (learnAlone === false) ctx.projects.setLearnAlone(project.id, false)
    const rule = 'Run the type check before handing in.'
    vi.spyOn(ctx.work, 'consult').mockResolvedValue('PROJECT RULE: ' + rule)
    const first = ctx.projects.createTask({ projectId: project.id, name: 'First task' })
    for (let index = 0; index < 3; index++) {
      const task = index === 0 || !distinct ? first : ctx.projects.createTask({ projectId: project.id, name: 'Next task' })
      ctx.projects.record(task.id, { sendBackNotes: ['Type check failed.'] })
      ctx.coordinator.proposeRule(ctx.projects.task(task.id)!)
      await vi.waitFor(() => expect(ctx.projects.task(task.id)?.sendBackNotes).toEqual([]))
      expect(ctx.knowledge.ruleNotes(project.id).map(note => note.body.trim())).toEqual(accepted && index === 2 ? [rule] : [])
    }
    const proposals = ctx.coordinator.messages(project.id).filter(message => message.action?.kind === 'accept-rule')
    expect(proposals).toHaveLength(distinct ? 3 : 1)
    expect(proposals.every(proposal => proposal.ok === true)).toBe(accepted)
    expect(ctx.coordinator.rulesToReview(project.id)).toHaveLength(accepted ? 0 : 1)
    expect(ctx.chats.history(sparkyChatId(project.id)).map(message => message.content)).toEqual(accepted
      ? ['Sparky accepted a rule that three tasks led to: Run the type check before handing in. You can remove it in Knowledge, Rules.'] : [])
  })

  it('silently dismisses expired proposals while automatic acceptance is off', async () => {
    const { ctx } = await machine()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Expired rules' })
    ctx.projects.setLearnAlone(project.id, false)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Fix' })
    const old = ctx.coordinator.ask(task, 'Old rule', { kind: 'accept-rule', label: 'Accept', rule: 'Old rule' })
    const fresh = ctx.coordinator.ask(task, 'Fresh rule', { kind: 'accept-rule', label: 'Accept', rule: 'Fresh rule' })
    const scope = 'project:' + project.id
    ctx.oplog.write(scope, 'coordination', old, { ts: Date.now() - 15 * 24 * 60 * 60_000 })
    ctx.coordinator.settle(project.id)
    const messages = ctx.coordinator.messages(project.id)
    expect(messages.find(message => message.id === old)).toMatchObject({ ok: true, answer: 'Rule proposal dismissed.' })
    expect(messages.find(message => message.id === fresh)?.ok).toBeUndefined()
    expect(ctx.chats.history(sparkyChatId(project.id))).toEqual([])
  })

  it('retains only the eight most recent bounded send-back notes', async () => {
    const { ctx } = await machine()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Recent feedback' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Fix' })
    vi.spyOn(ctx.work, 'start').mockImplementation(() => undefined)
    for (let index = 0; index < 12; index++) ctx.work.sendBack(task.id, `${index}:` + 'x'.repeat(4100))
    const notes = ctx.projects.task(task.id)!.sendBackNotes!
    expect(notes).toHaveLength(8)
    expect(notes[0]).toMatch(/^4:/)
    expect(notes.every(note => note.length === 4000)).toBe(true)
  })
  it.each([
    { classification: 'TASK ONLY', text: 'Add the missing test in tests/digest.test.ts for this change.' },
    { classification: 'DISCARD', text: 'Re-initialize the project repository.' },
  ])('keeps the original person note without proposing a rule for $classification feedback', async ({ classification, text }) => {
    const { ctx } = await machine()
    await ctx.plugin(Knowledge, { dir: join(folders.at(-1)!, 'knowledge') })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Task-only feedback' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Fix' })
    vi.spyOn(ctx.work, 'start').mockImplementation(() => undefined)
    const consult = vi.spyOn(ctx.work, 'consult').mockResolvedValue(classification)
    ctx.work.sendBack(task.id, text, 'person')
    await vi.waitFor(() => expect(ctx.projects.task(task.id)?.sendBackNotes).toEqual([]))
    expect(ctx.projects.task(task.id)?.notes).toEqual([
      expect.objectContaining({ text, state: 'recorded', kind: 'send-back' }),
    ])
    expect(consult.mock.calls[0]?.[0]).toContain(text)
    expect(ctx.coordinator.rulesToReview(project.id)).toEqual([])
    expect(ctx.knowledge.ruleNotes(project.id)).toEqual([])
  })

  it('drops proposals for finished and rewritten tasks and ignores a late draft', async () => {
    const { ctx } = await machine()
    await ctx.plugin(Knowledge, { dir: join(folders.at(-1)!, 'knowledge') })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Obsolete feedback' })
    const finished = ctx.projects.createTask({ projectId: project.id, name: 'To finish' })
    const rewritten = ctx.projects.createTask({ projectId: project.id, name: 'To rewrite' })
    const rule = 'Keep changes within the allowed files.'
    const ids = [finished, rewritten].map(task => ctx.coordinator.ask(task, rule, { kind: 'accept-rule', label: 'Accept', rule }))
    expect(ctx.coordinator.rulesToReview(project.id)[0]?.tasks).toHaveLength(2)
    const legacy = ctx.projects.createTask({ projectId: project.id, name: 'Already rewritten' })
    const legacyId = ctx.coordinator.ask(legacy, rule, { kind: 'accept-rule', label: 'Accept', rule })
    ctx.oplog.write('project:' + project.id, 'coordination', legacyId, { ts: Date.now() - 1000 })
    expect(ctx.coordinator.rulesToReview(project.id)[0]?.tasks).toHaveLength(2)
    ctx.projects.record(finished.id, { status: 'Done' })
    expect(ctx.coordinator.rulesToReview(project.id)[0]?.tasks).toHaveLength(1)

    let finish!: (rule: string) => void
    const pending = new Promise<string>(resolve => { finish = resolve })
    vi.spyOn(ctx.work, 'consult').mockReturnValue(pending)
    ctx.projects.record(rewritten.id, { sendBackNotes: ['Use the original files.'] })
    ctx.coordinator.proposeRule(ctx.projects.task(rewritten.id)!)
    await Promise.resolve()
    ctx.projects.updateTask(rewritten.id, { prompt: 'Use a new brief.' })
    finish('PROJECT RULE: ' + rule)
    await new Promise(resolve => setImmediate(resolve))

    expect(ctx.coordinator.rulesToReview(project.id)).toEqual([])
    ctx.coordinator.settle(project.id)
    expect(ctx.coordinator.messages(project.id)).toEqual(expect.arrayContaining(ids.map(id =>
      expect.objectContaining({ id, ok: true, answer: 'Rule proposal dismissed.' }))))
  })

  it('rechecks saved paraphrases, task-only proposals, and unsuitable rules', async () => {
    const { ctx } = await machine()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Saved proposals' })
    const rules = ['Stay within the allowed files.', 'Do not expand the file scope.', 'Cite the Settings screens by name.', 'Re-initialize the project repository.']
    const tasks = rules.map((_, index) => ctx.projects.createTask({ projectId: project.id, name: 'Task ' + index }))
    vi.spyOn(ctx.work, 'consult').mockImplementation(async (_, __, taskId) =>
      taskId === tasks[2]!.id ? 'TASK ONLY' : taskId === tasks[3]!.id ? 'DISCARD' : 'PROJECT RULE: ' + rules[0])
    rules.forEach((rule, index) => ctx.coordinator.ask(tasks[index]!, rule, { kind: 'accept-rule', label: 'Accept', rule }))
    expect(ctx.coordinator.rulesToReview(project.id)).toHaveLength(4)
    ctx.coordinator.checkSavedRules(project.id)
    await vi.waitFor(() => expect(ctx.coordinator.rulesToReview(project.id)).toEqual([
      expect.objectContaining({ rule: rules[0], tasks: expect.arrayContaining(tasks.slice(0, 2).map(task => task.code)) }),
    ]))
    expect(ctx.projects.task(tasks[2]!.id)?.notes?.[0]).toMatchObject({ text: rules[2], state: 'recorded' })
    expect(ctx.projects.task(tasks[3]!.id)?.notes ?? []).toEqual([])
    expect(ctx.coordinator.messages(project.id)).toContainEqual(expect.objectContaining({
      text: rules[3], ok: true, answer: 'Rule proposal dismissed.',
    }))
    const [group] = ctx.coordinator.rulesToReview(project.id)
    ctx.coordinator.done(project.id, group!.id)
    expect(ctx.coordinator.messages(project.id).filter(message => message.answer === 'Rule rejected.')).toHaveLength(2)
    expect(ctx.coordinator.rulesToReview(project.id)).toEqual([])
  })

  it('groups repeated feedback, accepts every proposal in the group, and carries the rule to builds and reviews', async () => {
    const { ctx } = await machine()
    const dataDir = folders.at(-1)!
    await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
    const project = projectWithCheckout(ctx, dataDir, { orgId: ctx.orgs.active(), name: 'Rules project' })
    ctx.projects.setReview(project.id, 'person')
    ctx.projects.setLearnAlone(project.id, false)
    answers = {}
    const builder = ctx.bots.create({ ...agent, name: 'Builder' })
    const consult = vi.spyOn(ctx.work, 'consult')
      .mockResolvedValueOnce('PROJECT RULE: Run the type check before handing in.')
      .mockImplementationOnce(async prompt => {
        expect(prompt).toContain('Run the type check before handing in.')
        return 'PROJECT RULE: Run the type check before handing in.'
      })
      .mockResolvedValueOnce('PROJECT RULE: Run the type check before handing in')
    for (const name of ['First', 'Second', 'Punctuation variant']) {
      const task = ctx.projects.createTask({ projectId: project.id, name, agentId: builder.id })
      ctx.projects.record(task.id, { sendBackNotes: ['Type check failed.'], status: 'Review' })
      ctx.coordinator.proposeRule(ctx.projects.task(task.id)!)
      await vi.waitFor(() => expect(ctx.projects.task(task.id)?.sendBackNotes).toEqual([]))
    }
    const proposals = ctx.coordinator.messages(project.id).filter(message => message.action?.kind === 'accept-rule')
    expect(proposals).toHaveLength(3)
    const [group] = ctx.coordinator.rulesToReview(project.id)
    expect(group?.tasks).toHaveLength(3)
    await ctx.plugin(Home)
    const summary = await ctx.home.summary()
    expect(summary.rulesToReview).toEqual([{ ...group, projectId: project.id }])
    expect(summary.review.every(item => item.questionId === undefined)).toBe(true)
    expect(settledBy(proposals[0]!, id => ctx.projects.task(id))).toBeUndefined()
    expect(ctx.knowledge.ruleNotes(project.id)).toHaveLength(0)
    ctx.coordinator.act(project.id, group!.id)
    ctx.coordinator.act(project.id, group!.id)
    expect(ctx.knowledge.ruleNotes(project.id)).toHaveLength(1)
    expect(ctx.coordinator.messages(project.id).filter(message => message.answer === 'Rule accepted.')).toHaveLength(3)
    const approved = ctx.projects.createTask({ projectId: project.id, name: 'Third', agentId: builder.id })
    consult.mockResolvedValueOnce('PROJECT RULE: 2. run the type check before handing in.')
    ctx.projects.record(approved.id, { sendBackNotes: ['Type check failed.'], status: 'Review' })
    ctx.coordinator.proposeRule(ctx.projects.task(approved.id)!)
    await vi.waitFor(() => expect(ctx.projects.task(approved.id)?.sendBackNotes).toEqual([]))
    expect(ctx.coordinator.messages(project.id).filter(message => message.action?.kind === 'accept-rule')).toHaveLength(3)
    const different = ctx.projects.createTask({ projectId: project.id, name: 'Fourth', agentId: builder.id })
    const differentRule = 'Run the affected tests before handing in.'
    consult.mockResolvedValueOnce('PROJECT RULE: ' + differentRule)
    ctx.projects.record(different.id, { sendBackNotes: ['Tests failed.'], status: 'Review' })
    ctx.coordinator.proposeRule(ctx.projects.task(different.id)!)
    await vi.waitFor(() => expect(ctx.projects.task(different.id)?.sendBackNotes).toEqual([]))
    const openProposals = ctx.coordinator.messages(project.id).filter(message => !message.ok && message.action?.kind === 'accept-rule')
    expect(openProposals.map(message => message.action)).toEqual([{ kind: 'accept-rule', label: 'Accept', rule: differentRule }])
    const secretId = ctx.coordinator.ask(approved, 'Secret rule', { kind: 'accept-rule', label: 'Accept', rule: 'key: sk-' + 'x'.repeat(24) })
    expect(() => ctx.coordinator.act(project.id, secretId)).toThrow(/key, a token/)
    expect(ctx.coordinator.messages(project.id).find(message => message.id === secretId)?.ok).not.toBe(true)
    const rules = ctx.knowledge.rules(project.id)
    expect(rules).toContain('Run the type check')
    expect(ctx.knowledge.relevant('type check', project.id)).not.toContain('Run the type check')
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Next', agentId: builder.id })
    const parts = workContext({ project, business: 'Test', task, agent: builder, rules })
    expect(parts.find(part => part.name === 'Project rules')).toMatchObject({ priority: 2, text: rules })
    const prompt = reviewPrompt({ ...task, rules }, '')
    const evidence = JSON.parse(prompt.split('\n\n').find(part => part.startsWith('{'))!)
    expect(reviewPrompt(evidence, '', 8192)).toContain('Run the type check')
    await ctx.plugin(Log, { dataDir })
    ctx.work.start(task.id)
    await vi.waitFor(() => expect(ctx.projects.task(task.id)?.status).toBe('Review'), { timeout: 5000 })
    ctx.effect(() => ctx.runtimes.add({ ...fake, id: 'builtin' }))
    const reviewer = ctx.bots.create({ ...agent, name: 'Reviewer', role: 'reviewer', runtime: 'builtin' })
    await ctx.work.reviewAnswer(reviewer.id, prompt)
    const rulesSent = { sourceCount: 1 }
    const journal = async (agentId: string) => (await ctx.log.query({ eventPrefix: 'knowledge.sent', agentId })).entries.map(entry => entry.data)
    expect(await journal(builder.id)).toEqual([rulesSent])
    expect(await journal(reviewer.id)).toEqual([rulesSent])
  })
})

it('waits for the window before applying a coordinator’s review and merge settings', async () => {
  const { ctx, remote, port } = await machine(true)
  const dataDir = folders.at(-1)!
  await ctx.plugin(SparkyDesk, { dataDir })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Review and merge' })
  ctx.projects.setReview(project.id, 'person')
  ctx.projects.setMergePolicy(project.id, ['private/**'], 700, 80_000, 12)
  const nodeId = ctx.nodes.self().id
  const merger = ctx.bots.create({ ...agent, name: 'Merger', role: 'merger' })
  const client = new CoordinatorClient(port, join(dataDir, 'coordinator-token'))
  const window = createApi(ctx, { ...apiHost, local: true }).handlers
  const read = () => callTool(client, 'project_settings', { project: project.id })
  const change = (field: string, value: unknown) => ({ project: project.id, field, value })
  const changes = {
    review: 'reviewer', merger: { nodeId, agentId: merger.id }, mergeAfterApproval: true,
    mergeMaxLines: 900, mergeMaxDiff: 100_000, checkMinutes: 20,
  }

  try {
    await client.pair(remote!.pairAgent('work', project.id).code, 'Settings coordinator')
    const before = await read()
    const proposals = new Map<string, string>()
    for (const [field, value] of Object.entries(changes)) {
      const result = await callTool(client, 'project_set_setting', change(field, value)) as { proposalId: string }
      expect(result).toMatchObject({
        status: 'pending', proposalId: expect.any(String), message: expect.stringContaining('confirm it in the PerkOS Runtime window'),
      })
      proposals.set(field, result.proposalId)
      expect(await read()).toEqual(before)
    }

    expect(await window['inbox.proposals']!()).toMatchObject([...proposals.values()].map(proposalId => ({
      projectId: project.id, proposalId, card: { kind: 'proposal', buttonOnly: true,
        rows: [{ setting: true, details: [expect.stringMatching(/^Current:/), expect.stringMatching(/^Proposed:/)] }] },
    })))
    for (const choice of ['do', 'cancel']) {
      await expect(callTool(client, 'sparky_confirm', { project: project.id, proposal: proposals.get('review'), choice }))
        .rejects.toThrow('in the window')
    }
    await expect(client.call('projects.sparky.decideProposal', [project.id, proposals.get('review'), true, 'button']))
      .rejects.toThrow('Confirm Sparky’s proposal in the PerkOS Runtime window.')
    await expect(client.call('projects.sparky.clear', [project.id])).rejects.toThrow('while a review or merge setting is pending')
    await expect(client.call('chats.clear', [sparkyChatId(project.id)])).rejects.toThrow('while a review or merge setting is pending')
    expect(await read()).toEqual(before)

    for (const [field, value] of Object.entries(changes)) {
      await window['projects.sparky.decideProposal']!(project.id, proposals.get(field), true, 'button')
      expect(await read()).toMatchObject({ [field]: value })
    }
    expect(await read()).toMatchObject(changes)
    expect(ctx.projects.project(project.id)?.mergeSensitivePaths).toEqual(['private/**'])
    expect(await window['inbox.proposals']!()).toEqual([])
    await expect(callTool(client, 'project_set_setting', change('reviewLimit', 0))).resolves.toMatchObject({ reviewLimit: 0 })
    expect(await window['inbox.proposals']!()).toEqual([])

    const { proposalId } = await client.call('projects.changeSetting', [project.id, { field: 'mergeAfterApproval', value: false }]) as { proposalId: string }
    await window['projects.sparky.decideProposal']!(project.id, proposalId, false, 'button')
    expect(await read()).toMatchObject({ mergeAfterApproval: true })
    expect(await window['inbox.proposals']!()).toEqual([])
  } finally {
    client.close()
  }
})

it('offers a desktop Inbox decision for a coordinator setting even without Sparky', async () => {
  const { ctx, remote, port } = await machine(true)
  const dataDir = folders.at(-1)!
  await ctx.plugin(SparkyDesk, { dataDir })
  ctx.bots.remove(sparkyOf(ctx.bots.list())!.id)
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Review decisions' })
  const client = new CoordinatorClient(port, join(dataDir, 'coordinator-token'))
  const window = createApi(ctx, { ...apiHost, local: true }).handlers
  const ask = () => client.call('projects.changeSetting', [project.id, { field: 'mergeAfterApproval', value: true }]) as Promise<{ proposalId: string }>

  try {
    await client.pair(remote!.pairAgent('work', project.id).code, 'Settings coordinator')
    const { proposalId } = await ask()
    expect(await window['inbox.proposals']!()).toEqual([expect.objectContaining({
      projectId: project.id, chatId: sparkyChatId(project.id), proposalId,
      card: expect.objectContaining({ kind: 'proposal', available: true, buttonOnly: true }),
    })])
    await window['projects.sparky.decideProposal']!(project.id, proposalId, true, 'button')
    expect(ctx.projects.project(project.id)?.mergeAfterApproval).toBe(true)
    expect(await window['inbox.proposals']!()).toEqual([])

    await ask()
    await window['projects.sparky.clear']!(project.id)
    expect(await window['inbox.proposals']!()).toEqual([])
  } finally {
    client.close()
  }
})

it('refuses protected setting requests when Runtime has no confirmation window', async () => {
  const { ctx, remote, port } = await machine(true)
  const dataDir = folders.at(-1)!
  await ctx.plugin(SparkyDesk, { dataDir, headless: true })
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Standalone server' })
  ctx.projects.setReview(project.id, 'person')
  answers = { Sparky: () => 'I can propose using a reviewer.\nPROPOSE: [{"kind":"setting","field":"review","value":"reviewer"}]' }
  const client = new CoordinatorClient(port, join(dataDir, 'coordinator-token'))
  const noWindow = 'The standalone server has no confirmation window.'

  try {
    await client.pair(remote!.pairAgent('work', project.id).code, 'Settings coordinator')
    await expect(callTool(client, 'project_set_setting', { project: project.id, field: 'review', value: 'reviewer' }))
      .rejects.toThrow(noWindow)
    const reply = await callTool(client, 'sparky_chat', { project: project.id, message: 'Use a reviewer.' })
    expect(reply).toMatchObject({ text: expect.stringContaining(noWindow) })
    expect(reply).not.toHaveProperty('proposal')
    expect(ctx.projects.project(project.id)?.review).toBe('person')
    expect(ctx.sparkyDesk.pendingProposals(true)).toEqual([])
    await expect(callTool(client, 'project_set_setting', { project: project.id, field: 'reviewLimit', value: 0 }))
      .resolves.toMatchObject({ reviewLimit: 0 })
  } finally {
    client.close()
  }
})

describe('choosing a linked computer as project router', () => {
  const coordinatorTools = (ctx: Context, linkRouter?: boolean): CoordinatorClient => {
    const { handlers } = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate', ...(linkRouter ? { linkRouter } : {}) })
    return { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient
  }
  const studio = { id: 'studio', name: 'Mac Studio', url: 'https://studio.test', state: 'online' as const, linkedAt: 0, queued: [] }
  const route = (project: string, value: unknown) => ({ project, field: 'router', value })

  it('forwards the choice to a linked computer from the window', async () => {
    const { ctx } = await machine()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Routing' })
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([studio])
    const call = vi.spyOn(ctx.nodes, 'call').mockResolvedValue({ project: project.id, router: { nodeId: 'studio', name: 'Mac Studio' } })
    const { handlers } = createApi(ctx, { ...apiHost, local: true })
    await expect(handlers['projects.routeTo']!(project.id, 'studio'))
      .resolves.toMatchObject({ router: { nodeId: 'studio' } })
    expect(call).toHaveBeenCalledExactlyOnceWith('studio', 'projects.takeRouter', [project.id], AT_THE_WINDOW)
  })

  it('refuses routing choices from a coordinator even with the device switch on', async () => {
    const { ctx } = await machine()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Routing' })
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([studio])
    const call = vi.spyOn(ctx.nodes, 'call').mockResolvedValue(undefined)
    for (const client of [coordinatorTools(ctx), coordinatorTools(ctx, true)]) {
      await expect(callTool(client, 'project_set_setting', route(project.id, { nodeId: 'studio' })))
        .rejects.toThrow('PerkOS Runtime window')
    }
    const { handlers } = createApi(ctx, { ...apiHost, local: true })
    await expect(handlers['projects.routeTo']!(project.id, 'stranger')).rejects.toThrow('Choose a computer linked to this one.')
    for (const value of [{}, { nodeId: '' }, { nodeId: 'studio', moves: true }]) {
      await expect(callTool(coordinatorTools(ctx, true), 'project_set_setting', route(project.id, value))).rejects.toThrow('Choose the router')
    }
    expect(call).not.toHaveBeenCalled()
    expect(ctx.projects.router(project.id)).toBeUndefined()
  })

  it('sets and clears the local router only from the window', async () => {
    const { ctx } = await machine()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Routing' })
    const client = coordinatorTools(ctx)
    const { handlers } = createApi(ctx, { ...apiHost, local: true })
    await expect(callTool(client, 'project_set_setting', route(project.id, 'here'))).rejects.toThrow('PerkOS Runtime window')
    handlers['projects.setRouter']!(project.id, { here: true })
    expect(ctx.projects.router(project.id)).toMatchObject({ nodeId: ctx.nodes.self().id })
    await expect(callTool(client, 'project_set_setting', route(project.id, 'nobody'))).rejects.toThrow('PerkOS Runtime window')
    handlers['projects.setRouter']!(project.id, null)
    expect(ctx.projects.router(project.id)).toBeUndefined()
    await expect(callTool(client, 'project_set_setting', route(project.id, 'elsewhere'))).rejects.toThrow('Invalid value')
  })

  it('takes the router only from a linked window of the same person that may change settings', async () => {
    const { ctx } = await machine()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Routing' })
    const may = (...allowed: string[]) => ({ agents: 'all' as const, projects: 'all' as const, may: allowed as never, completed: 0, givenAt: 0, givenBy: 'Test' })
    const grants = new Map<string, ReturnType<typeof may> & { endedAt?: number }>([
      ['full', may(...LINK_ACTIONS)], ['look', may('see state')], ['ended', { ...may(...LINK_ACTIONS), endedAt: 1 }],
      ['partial', { ...may(...LINK_ACTIONS), projects: [project.id] as never }],
    ])
    linkGrants.set(ctx.root, nodeId => grants.get(nodeId))
    const asking = AT_THE_WINDOW
    const take = (host: Record<string, unknown>) => createApi(ctx, { ...apiHost, local: false, ...host } as never).handlers['projects.takeRouter']!(project.id)
    const refusals: Array<Record<string, unknown>> = [
      { scope: 'coordinate', linkRouter: true },
      { peer: 'full', asking },
      { peer: 'look', sameAccount: true, asking },
      { peer: 'ended', sameAccount: true, asking },
      { peer: 'partial', sameAccount: true, asking },
      { peer: 'unknown', sameAccount: true, asking },
      { peer: 'full', sameAccount: true, asking: { for: { kind: 'coordinator', name: 'Planner' }, scope: 'coordinate' } },
      { peer: 'full', sameAccount: true, asking: { for: { kind: 'agent', agentId: 'a' }, scope: 'coordinate' } },
      { peer: 'full', sameAccount: true, asking: { for: { kind: 'person', device: 'Phone' }, scope: 'act' } },
    ]
    for (const host of refusals) expect(() => take(host), JSON.stringify(host)).toThrow()
    expect(() => take(refusals[1]!)).toThrow(ROUTER_FROM_OWN_COMPUTER)
    expect(ctx.projects.router(project.id)).toBeUndefined()
    expect(take({ peer: 'full', sameAccount: true, asking })).toMatchObject({ router: { nodeId: ctx.nodes.self().id } })
    expect(ctx.projects.router(project.id)).toMatchObject({ nodeId: ctx.nodes.self().id })
  })
})

describe('linking two owned computers', () => {
  const coordinatorTools = (ctx: Context, linkRouter?: boolean): CoordinatorClient => {
    const { handlers } = createApi(ctx, { ...apiHost, local: false, scope: 'coordinate', ...(linkRouter ? { linkRouter } : {}) })
    return { call: async (method: string, args: unknown[] = []) => handlers[method]!(...args) } as CoordinatorClient
  }
  const own = { agents: 'all' as const, projects: 'all' as const, may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Test' }

  it('stays behind the device switch and calls nodes.linkOwned only when that switch is on', async () => {
    expect(tools.find(tool => tool.name === 'link_computers')?.inputSchema.required).toEqual(['computer', 'other'])
    const { ctx } = await machine()
    const linkOwned = vi.spyOn(ctx.nodes, 'linkOwned')
    await expect(callTool(coordinatorTools(ctx), 'link_computers', { computer: 'studio', other: 'mini' })).rejects.toThrow(COORDINATOR_NO_LINK)
    await expect(callTool(coordinatorTools(ctx), 'link_computers', { computer: 'studio', other: 'mini' })).rejects.toThrow('May link computers and choose the router')
    await expect(callTool(coordinatorTools(ctx, true), 'link_computers', { computer: 'studio', other: 'studio' })).rejects.toThrow('Choose two different computers.')
    expect(linkOwned).not.toHaveBeenCalled()
    linkOwned.mockResolvedValue({ computers: [{ id: 'studio', name: 'Studio' }, { id: 'mini', name: 'Mini' }], permission: own })
    await expect(callTool(coordinatorTools(ctx, true), 'link_computers', { computer: 'studio', other: 'mini' })).resolves.toMatchObject({
      computers: [{ id: 'studio' }, { id: 'mini' }], permission: { agents: 'all', projects: 'all' },
    })
    expect(linkOwned).toHaveBeenCalledExactlyOnceWith('studio', 'mini')
  })

  it('refuses a computer that is not linked here and a guest computer', async () => {
    const { ctx } = await machine()
    await expect(ctx.nodes.linkOwned('missing', 'also-missing')).rejects.toThrow(LINK_NOT_HERE)
    const laptop = await machine(true)
    const guestHome = await machine(true)
    const studio = await machine(true)
    const address = 'http://127.0.0.1:' + guestHome.remote!.port
    const invite = guestHome.remote!.invite(address, { agents: ['a'], projects: ['p'], may: ['see state'], until: Date.now() + 60_000 })
    await approvePending(laptop.ctx.nodes, guestHome.remote!, await laptop.ctx.nodes.link(invite.text, ''))
    await linkComputers(laptop.ctx.nodes, studio.remote!)
    await vi.waitFor(() => expect(laptop.ctx.nodes.list().every(node => node.state === 'online')).toBe(true), { timeout: 8000 })
    const before = studio.remote!.status().devices.length
    await expect(callTool(coordinatorTools(laptop.ctx, true), 'link_computers', {
      computer: guestHome.ctx.nodes.self().id, other: studio.ctx.nodes.self().id,
    })).rejects.toThrow(LINK_GUEST)
    expect(studio.remote!.status().devices).toHaveLength(before)
    expect(guestHome.remote!.linkRequests()).toEqual([])
  }, 30_000)

  it('links two owned computers with a notice and a journal entry on each, and unlinks from the one that dialed', async () => {
    const start = folders.length
    const laptop = await machine(true)
    const studio = await machine(true)
    const mini = await machine(true)
    const dirs = folders.slice(start)
    await Promise.all([laptop, studio, mini].map((each, index) => each.ctx.plugin(Log, { dataDir: dirs[index]! })))
    await linkComputers(laptop.ctx.nodes, studio.remote!)
    await linkComputers(laptop.ctx.nodes, mini.remote!)
    await vi.waitFor(() => expect(laptop.ctx.nodes.list().every(node => node.state === 'online')).toBe(true), { timeout: 8000 })
    const studioHeard: unknown[] = []
    const miniHeard: unknown[] = []
    studio.ctx.on('link/joined', event => studioHeard.push(event))
    mini.ctx.on('link/joined', event => miniHeard.push(event))
    const studioJournal = vi.spyOn(studio.ctx.log, 'write')
    const miniJournal = vi.spyOn(mini.ctx.log, 'write')
    const studioId = studio.ctx.nodes.self().id
    const miniId = mini.ctx.nodes.self().id
    // The coordinator cannot approve: each computer's window does, once.
    await expect(callTool(coordinatorTools(laptop.ctx, true), 'link_computers', { computer: miniId, other: studioId })).rejects.toThrow(INTRODUCTION_WAITS)
    const linked = await linkOnceApproved(() => callTool(coordinatorTools(laptop.ctx, true), 'link_computers', { computer: miniId, other: studioId }),
      studio.remote!, mini.remote!) as { permission: { until?: number; taskLimit?: number; givenBy: string } }
    const askedBy = { id: laptop.ctx.nodes.self().id, name: expect.any(String) }
    expect(linked.permission).toMatchObject({ agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0 })
    expect(linked.permission.until).toBeUndefined()
    expect(linked.permission.taskLimit).toBeUndefined()
    const miniDevice = () => studio.remote!.status().devices.find(device => device.fingerprint === mini.ctx.nodes.self().fingerprint)
    expect(miniDevice()?.permission).toMatchObject({ agents: 'all', projects: 'all', may: [...LINK_ACTIONS], completed: 0, givenBy: linked.permission.givenBy })
    expect(miniDevice()?.permission).not.toHaveProperty('until')
    expect(miniDevice()?.permission).not.toHaveProperty('taskLimit')
    expect(miniDevice()?.invitationId).toBeUndefined()
    expect(studio.remote!.currentInvitation()).toBeUndefined()
    expect(mini.remote!.currentInvitation()).toBeUndefined()
    // Studio says the join once Mini connects: until then the laptop could still take it back.
    await vi.waitFor(() => expect(studioHeard).toEqual([{ type: 'link/joined', id: miniId, name: mini.ctx.nodes.self().name }]), { timeout: 8000 })
    expect(miniHeard).toEqual([{ type: 'link/joined', id: studioId, name: studio.ctx.nodes.self().name }])
    expect(studioJournal).toHaveBeenCalledWith('info', 'link.approved', { data: {
      id: miniId, fingerprint: mini.ctx.nodes.self().fingerprint, approvedBy: linked.permission.givenBy, askedBy,
    } })
    expect(miniJournal).toHaveBeenCalledWith('info', 'link.approved', { data: {
      id: studioId, fingerprint: studio.ctx.nodes.self().fingerprint, approvedBy: linked.permission.givenBy, askedBy,
    } })
    await vi.waitFor(() => expect(mini.ctx.nodes.list().some(node => node.id === studioId && node.state === 'online')).toBe(true), { timeout: 8000 })
    await mini.ctx.nodes.unlink(studioId)
    await vi.waitFor(() => {
      expect(mini.ctx.nodes.list().some(node => node.id === studioId)).toBe(false)
      expect(miniDevice()).toBeUndefined()
    }, { timeout: 8000 })
  }, 30_000)
})

it('recovers an exact review request after both linked profiles restart without requesting another Review', async () => {
  let laptop = await machine()
  const senderDir = folders.at(-1)!
  const senderId = laptop.ctx.nodes.self().id
  const studio = await machine(true)
  const ownerDir = folders.at(-1)!
  await studio.ctx.plugin(Repair, { everyMs: 0 })
  await studio.ctx.plugin(Log, { dataDir: ownerDir })
  const owner = await linkComputers(laptop.ctx.nodes, studio.remote!)
  const project = studio.ctx.projects.create({ orgId: studio.ctx.orgs.active(), name: 'Review recovery' })
  laptop.ctx.projects.adopt({ id: project.id, name: project.name })
  const task = studio.ctx.projects.createTask({ projectId: project.id, name: 'Review the report', ownerNode: owner.id })
  studio.ctx.projects.record(task.id, { status: 'Review', result: 'First delivery', reviewTree: 'first', reviewRounds: 4,
    reviewNotice: 'Needs another review.' })
  const legacy = studio.ctx.projects.createTask({ projectId: project.id, name: 'A request from an older card', ownerNode: owner.id })
  studio.ctx.projects.record(legacy.id, { status: 'Review', result: 'Legacy delivery', reviewRounds: 4,
    reviewNotice: 'Needs another review.' })
  const unsent = studio.ctx.projects.createTask({ projectId: project.id, name: 'An unsent request', ownerNode: owner.id })
  studio.ctx.projects.record(unsent.id, { status: 'Review', reviewTree: 'unsent', reviewRounds: 4, reviewNotice: 'Needs another review.' })
  await vi.waitFor(() => expect(laptop.ctx.nodes.list()[0]?.state).toBe('online'))
  await laptop.ctx.oplogSync.sync(owner.id)
  expect(studio.remote!.status().devices.find(device => device.computer)?.encrypted).toBe(true)
  const seen = laptop.ctx.projects.task(task.id)!
  const revision = await reviewAgainRevision(seen)
  const initialOwnerReview = studio.ctx.projects.task(task.id)!
  expect(revision).toEqual(await reviewAgainRevision(initialOwnerReview))
  expect(canReviewAgain(initialOwnerReview)).toBe(true)
  let window = createApi(laptop.ctx, { ...apiHost, local: true })
  const send = () => window.handlers[REQUEST_REVIEW_AGAIN]!(task.id, revision)
  const pending = (id = task.id) => window.handlers[PENDING_REVIEW_AGAIN]!(id) as PendingReviewAgain | undefined
  const recover = (id = task.id) => window.handlers[RECOVER_REVIEW_AGAIN]!(id, pending(id)!.requestId)

  const unsupported = vi.spyOn(laptop.ctx.nodes, 'call').mockRejectedValueOnce(new Error(`Unknown call ${REVIEW_AGAIN_RECEIPT}.`))
  try {
    await expect(send()).rejects.toThrow('Update Runtime')
    expect(unsupported).toHaveBeenCalledOnce()
    expect(unsupported.mock.calls[0]?.[1]).toBe(REVIEW_AGAIN_RECEIPT)
    expect(pending()).toBeUndefined()
  } finally {
    unsupported.mockRestore()
  }
  const legacyTask = laptop.ctx.projects.task(legacy.id)!
  const legacyRevision = JSON.stringify([legacyTask.projectId, legacyTask.ownerCounter ?? 0, reviewDeliveryRevision(legacyTask),
    legacyTask.updatedAt, legacyTask.reviewAttempt, legacyTask.reviewRounds, legacyTask.reviewRoundLimit, legacyTask.reviewedAt,
    null, null, null])
  const checkOldCard = () => window.handlers[REVIEW_AGAIN_EXACT]!(legacy.id, legacyRevision)
  await expect(checkOldCard()).rejects.toThrow(REVIEW_AGAIN_CLIENT_UPDATE)
  expect(studio.ctx.projects.task(legacy.id)?.reviewRounds).toBe(4)
  // Synthetic rows written by the preceding selector format, before reopening either profile.
  const legacyHash = createHash('sha256').update(legacyRevision).digest('hex')
  const legacyAt = Date.now()
  studio.ctx.db.database.prepare(`INSERT INTO review_again_receipts
    (project_id, task_id, owner_node, owner_counter, revision_hash, caller, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(project.id, legacy.id, owner.id, legacyTask.ownerCounter ?? 0, legacyHash, `peer:${senderId}`, legacyAt)
  saveReviewAgain(laptop.ctx.db.database, reviewAgainScope(laptop.ctx, legacy.id), legacyHash)
  const legacyReceipt = { status: 'requested', at: legacyAt }
  const call = laptop.ctx.nodes.call.bind(laptop.ctx.nodes)
  const beforeSend = vi.spyOn(laptop.ctx.nodes, 'call').mockImplementation((peer, method, ...args) =>
    method === REVIEW_AGAIN_EXACT ? Promise.reject(new Error('Request lost before reaching the owner.')) : call(peer, method, ...args))
  try {
    await expect(window.handlers[REQUEST_REVIEW_AGAIN]!(unsent.id, await reviewAgainRevision(laptop.ctx.projects.task(unsent.id)!)))
      .rejects.toThrow('before reaching the owner')
  } finally {
    beforeSend.mockRestore()
  }
  await expect(recover(unsent.id)).resolves.toEqual({ status: 'not-recorded' })
  expect(studio.ctx.projects.task(unsent.id)?.reviewRounds).toBe(4)
  const sendFrame = WebSocket.prototype.send
  let lostReceipt: ReviewAgainReceipt | undefined
  const drop = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function(this: WebSocket, ...args: Parameters<typeof sendFrame>) {
    const [data] = args
    if (typeof data === 'string' && !lostReceipt) {
      const message = JSON.parse(data) as { result?: ReviewAgainReceipt }
      if (message.result?.status === 'requested' && typeof message.result.at === 'number') {
        lostReceipt = message.result
        this.terminate()
        return
      }
    }
    return Reflect.apply(sendFrame, this, args)
  })
  try {
    await expect(send()).rejects.toThrow(/offline|lost|closed|disconnected|not connected/i)
    expect(lostReceipt).toEqual({ status: 'requested', at: expect.any(Number) })
    const saved = pending()!
    expect(saved).toEqual({ requestId: expect.any(String), openedAt: expect.any(Number), delivery: undefined })
    expect(laptop.ctx.db.database.prepare('SELECT revision_hash FROM pending_review_again WHERE task_id=?').get(task.id))
      .toEqual({ revision_hash: createHash('sha256').update(revision).digest('hex') })
    drop.mockRestore()
    expect(studio.ctx.projects.task(task.id)?.reviewRounds).toBeUndefined()
    await studio.remote!.dispose()
    await studio.ctx.fiber.dispose()
    window.dispose()
    await laptop.ctx.fiber.dispose()

    const reopened = await machine(true, ownerDir, studio.port)
    await reopened.ctx.plugin(Repair, { everyMs: 0 })
    await reopened.ctx.plugin(Log, { dataDir: ownerDir })
    reopened.ctx.projects.record(task.id, { result: 'Replacement delivery', reviewTree: 'second', reviewRounds: 5 })
    reopened.ctx.projects.record(legacy.id, { result: 'Replacement for the old card', reviewRounds: 5 })
    laptop = await machine(false, senderDir)
    window = createApi(laptop.ctx, { ...apiHost, local: true })
    expect(laptop.ctx.nodes.self().id).toBe(senderId)
    await vi.waitFor(() => expect(laptop.ctx.nodes.list().find(node => node.id === owner.id)?.state).toBe('online'))
    await laptop.ctx.oplogSync.sync(owner.id)
    const replacement = laptop.ctx.projects.task(task.id)!
    expect(replacement.reviewTree).toBe('second')
    expect(pending()).toEqual(saved)
    await expect(window.handlers[REQUEST_REVIEW_AGAIN]!(task.id, await reviewAgainRevision(replacement))).rejects.toThrow('Check or discard')
    const peer = reopened.remote!.status().devices.find(device => device.computer)!
    reopened.remote!.setLinkPermission(peer.id, { projects: 'all', agents: 'all', may: ['see state'] })
    await expect(recover()).rejects.toThrow(/not allowed|may not|permission|own window|from this device/i)
    await expect(checkOldCard()).rejects.toThrow(/not allowed|may not|permission|own window|from this device/i)
    reopened.remote!.setLinkPermission(peer.id, { projects: 'all', agents: 'all', may: ['approve and merge'] })
    await vi.waitFor(() => expect(laptop.ctx.nodes.sharingFrom(owner.id)?.projects).toEqual([]))
    await expect(recover()).rejects.toThrow(/not allowed|may not|permission|own window|from this device/i)
    await expect(checkOldCard()).rejects.toThrow(/not allowed|may not|permission|own window|from this device/i)
    reopened.remote!.setLinkPermission(peer.id, { projects: 'all', agents: 'all', may: LINK_ACTIONS })
    await vi.waitFor(() => expect(laptop.ctx.nodes.sharingFrom(owner.id)?.projects).toBe('all'))
    await expect(recover()).resolves.toEqual(lostReceipt)
    await expect(recover(legacy.id)).resolves.toEqual(legacyReceipt)
    await expect(checkOldCard()).resolves.toEqual(legacyReceipt)
    expect(reopened.ctx.projects.task(legacy.id)).toMatchObject({ result: 'Replacement for the old card', reviewRounds: 5 })
    expect((await reopened.ctx.log.query({ taskId: legacy.id, eventPrefix: 'review.asked_again' })).entries).toHaveLength(0)
    await expect(window.handlers[REVIEW_AGAIN_EXACT]!(task.id, revision)).resolves.toEqual(lostReceipt)
    const { sessions } = reopened.remote as unknown as {
      sessions: Map<string, { said(asking: typeof AT_THE_WINDOW): ReturnType<typeof createApi>['handlers'] }>
    }
    const ownerHandlers = sessions.get(peer.id)!.said(AT_THE_WINDOW)
    const receiptHandler = ownerHandlers[REVIEW_AGAIN_RECEIPT]!
    const legacyRestart = vi.spyOn(ownerHandlers, REVIEW_AGAIN_EXACT)
    delete ownerHandlers[REVIEW_AGAIN_RECEIPT]
    try {
      await expect(recover()).rejects.toThrow('Update Runtime')
      await expect(checkOldCard()).rejects.toThrow('Update Runtime')
      expect(legacyRestart).not.toHaveBeenCalled()
    } finally {
      ownerHandlers[REVIEW_AGAIN_RECEIPT] = receiptHandler
      legacyRestart.mockRestore()
    }
    const olderDenied = vi.spyOn(laptop.ctx.nodes, 'call')
      .mockRejectedValueOnce(new Error(`This computer is not allowed to ${LINK_ACTIONS[5]} here.`))
    try {
      await expect(recover()).rejects.toThrow('Update Runtime')
      expect(olderDenied).toHaveBeenCalledOnce()
    } finally {
      olderDenied.mockRestore()
    }
    const ownerWindow = createApi(reopened.ctx, { ...apiHost, local: true })
    const hash = createHash('sha256').update(revision).digest('hex')
    try {
      expect(ownerWindow.handlers[REVIEW_AGAIN_RECEIPT]!(task.id, project.id, owner.id, replacement.ownerCounter ?? 0, hash))
        .toEqual({ status: 'not-recorded' })
      expect(() => ownerWindow.handlers[REVIEW_AGAIN_RECEIPT]!(task.id, project.id, owner.id, (replacement.ownerCounter ?? 0) + 1, hash))
        .toThrow('This review changed')
    } finally {
      ownerWindow.dispose()
    }
    const paired = createApi(laptop.ctx, { ...apiHost, local: false, deviceId: 'test-phone', scope: 'act' })
    try {
      expect(() => paired.handlers[PENDING_REVIEW_AGAIN]!(task.id)).toThrow(NOT_FROM_A_DEVICE)
      expect(() => paired.handlers[REVIEW_AGAIN_RECEIPT]!(task.id, project.id, owner.id, 0, hash)).toThrow(NOT_FROM_A_DEVICE)
    } finally {
      paired.dispose()
    }
    window.handlers[DISCARD_REVIEW_AGAIN]!(task.id, 'another-request')
    expect(pending()).toEqual(saved)
    let reply!: (receipt: ReviewAgainReceipt) => void
    const response = new Promise<ReviewAgainReceipt>(resolve => { reply = resolve })
    const waiting = vi.spyOn(laptop.ctx.nodes, 'call').mockReturnValueOnce(response)
    try {
      const checking = recover()
      window.handlers[DISCARD_REVIEW_AGAIN]!(task.id, saved.requestId)
      reply(lostReceipt!)
      await expect(checking).rejects.toThrow('no longer available')
      expect(pending()).toBeUndefined()
    } finally {
      waiting.mockRestore()
    }
    await expect(window.handlers[RECOVER_REVIEW_AGAIN]!(task.id, saved.requestId)).rejects.toThrow('no longer available')
    expect(reopened.ctx.projects.task(task.id)).toMatchObject({ result: 'Replacement delivery', reviewRounds: 5 })
    expect((await reopened.ctx.log.query({ taskId: task.id, eventPrefix: 'review.asked_again' })).entries).toHaveLength(1)
  } finally {
    drop.mockRestore()
    window.dispose()
  }
}, 15_000)

it('recovers an exact Stop over TLS and keeps a replacement Build running', async () => {
  const { replica, studio, ownerDir, owner, task } = await linkedBuilderNote(async () => {}, true)
  const api = createApi(replica.ctx, { ...apiHost, local: true })
  const original = studio.ctx.work.stopExactBuild.bind(studio.ctx.work)
  const first = studio.ctx.projects.task(task.id)!
  const revision = buildStopRevision(replica.ctx.projects.task(task.id))!
  expect(revision).toBe(buildStopRevision(first))
  let record!: (receipt: ReturnType<typeof original>) => void
  let release!: () => void
  const recorded = new Promise<ReturnType<typeof original>>(resolve => { record = resolve })
  const withheld = new Promise<void>(resolve => { release = resolve })
  const holdAck = vi.spyOn(studio.ctx.work, 'stopExactBuild').mockImplementation((...args) => {
    const result = original(...args)
    record(result)
    // Pause only delivery of the receipt so the real TLS link can close after the owner recorded it.
    return withheld.then(() => result) as unknown as typeof result
  })
  const send = () => api.handlers[STOP_EXACT_BUILD]!(task.id, revision)
  const lookup = (selector = revision) => api.handlers[EXACT_BUILD_STOP_RECEIPT]!(task.id, selector)
  try {
    const transport = studio.remote as unknown as {
      authorizeLink(device: string, peer: string, method: string, args: unknown[]): { error?: string }
    }
    const authorize = transport.authorizeLink.bind(transport)
    const older = vi.spyOn(transport, 'authorizeLink').mockImplementation((...args) => args[2] === EXACT_BUILD_STOP_RECEIPT
      ? { error: `This computer is not allowed to ${LINK_ACTIONS[5]} here.` } : authorize(...args))
    try {
      await expect(lookup()).rejects.toThrow('Update Runtime on the computer running this build')
    } finally { older.mockRestore() }
    await expect(lookup()).resolves.toEqual({ status: 'not-recorded' })
    expect(holdAck).not.toHaveBeenCalled()
    expect(studio.ctx.work.states()).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: task.id, runId: first.attempt!.runId, state: 'working' }),
    ]))
    const lost = expect(send()).rejects.toThrow(/offline|lost|closed|disconnected|not connected/i)
    const receipt = await recorded
    expect(receipt).toEqual({ status: 'requested', runId: first.attempt!.runId })
    await vi.waitFor(() => expect(studio.ctx.projects.task(task.id)?.status).toBe('Backlog'))
    await studio.remote!.stop()
    release()
    await lost
    holdAck.mockRestore()
    await studio.remote!.dispose()
    await studio.ctx.fiber.dispose()

    const reopened = await machine(true, ownerDir, studio.port, true)
    expect(reopened.remote!.status().reach).toBe('local')
    await vi.waitFor(() => expect(replica.ctx.nodes.list().find(node => node.id === owner.id)?.state).toBe('online'), { timeout: 5_000 })
    const device = reopened.remote!.status().devices.find(item => item.computer)!
    expect(device.encrypted).toBe(true)
    await expect(send()).resolves.toEqual(receipt)
    await expect(send()).resolves.toEqual(receipt)
    reopened.remote!.setLinkPermission(device.id, { projects: 'all', agents: 'all', may: ['see state'] })
    await expect(send()).rejects.toThrow(/not allowed|may not|permission|own window|from this device/i)
    await expect(lookup()).rejects.toThrow(/not allowed|may not|permission|own window|from this device/i)
    reopened.remote!.setLinkPermission(device.id, { projects: 'all', agents: 'all', may: LINK_ACTIONS })

    const builder = reopened.ctx.bots.get(task.agentId!)!
    reopened.ctx.effect(() => reopened.ctx.runtimes.add({
      ...fake, id: builder.runtime, worksInFolders: true,
      status: async () => ({ ...await fake.status(), id: builder.runtime }),
    }))
    reopened.ctx.provide('engine')
    let entered!: () => void
    const restarted = new Promise<void>(resolve => { entered = resolve })
    reopened.ctx.set('engine', {
      serves: () => true,
      async turn(turn: EngineTurn) {
        entered()
        if (!turn.signal.aborted) await new Promise<void>(resolve => turn.signal.addEventListener('abort', () => resolve(), { once: true }))
        return { outcome: { kind: 'completed' }, tools: [] }
      },
    })
    reopened.ctx.work.start(task.id)
    await restarted
    const replacement = reopened.ctx.projects.task(task.id)!
    expect(replacement.attempt?.runId).not.toBe(first.attempt?.runId)
    const nextRevision = buildStopRevision(replacement)!
    await expect(send()).rejects.toThrow(/build changed/i)
    await expect(lookup()).resolves.toEqual(receipt)
    await expect(lookup(nextRevision)).resolves.toEqual({ status: 'not-recorded' })
    const differentEpoch = buildStopRevision({ ...first, ownerCounter: (first.ownerCounter ?? 0) + 1 })!
    await expect(lookup(differentEpoch)).rejects.toThrow('This saved build stop is no longer available.')
    const ownerWindow = createApi(reopened.ctx, { ...apiHost, local: true })
    try {
      await expect(ownerWindow.handlers[EXACT_BUILD_STOP_RECEIPT]!(task.id, revision)).resolves.toEqual({ status: 'not-recorded' })
    } finally { ownerWindow.dispose() }
    expect(reopened.ctx.work.states()).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: task.id, runId: replacement.attempt!.runId, state: 'working' }),
    ]))
    const next = { status: 'requested', runId: replacement.attempt!.runId }
    await expect(api.handlers[STOP_EXACT_BUILD]!(task.id, nextRevision)).resolves.toEqual(next)
    await vi.waitFor(() => expect(reopened.ctx.work.states()).toHaveLength(0))
    await expect(lookup()).resolves.toEqual(receipt)
    await expect(lookup(nextRevision)).resolves.toEqual(next)
  } finally {
    release()
    holdAck.mockRestore()
    api.dispose()
  }
}, 20_000)
