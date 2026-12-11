import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveBoardColumn, type BoardColumn } from '../src/shared/board-columns'
import { buildApi } from '../src/shared/client'
import { createApi } from '../src/main/api'
import { linkCall } from '../src/main/link-permission'
import type { LinkPermission } from '../src/shared/contract'
import { reviewSource } from '../src/main/core/work'
import type { BuilderLimit, ReviewRecord, Task, TaskPlanning } from '../src/shared/contract'
import { projectBrief } from '../src/main/core/project-chat'
import { Log } from '../src/main/core/log'
import { planPrompt } from '../src/main/core/plan'
import { Bots } from '../src/main/core/bots'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { currentTaskStep, withTaskStep } from '../src/main/core/run-temp'
import { PLAIN_FOLDER_ELSEWHERE, ROUTING_VERSION, TASK_LEASE, TASK_LEASE_TAKEOVER_MS, taskLease, type RouterStatus } from '../src/shared/routing'
import { waitingFor, waitingLabel } from '../src/shared/tasks'
import { PERSON_APPROVED } from '../src/shared/review-exits'
import { BeforeApply } from './fixtures/oplog-before-apply'
import { sharedData, testCheckout } from './shared-data'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-agent-projects-'))
})

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

async function core(folder = dataDir): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Orgs, { dataDir: folder })
  await ctx.plugin(Bots, { dataDir: folder })
  await sharedData(ctx, folder)
  await ctx.plugin(Projects, { dataDir: folder })
  return ctx
}

const desktop = { local: true, pickFolder: async () => undefined, openExternal: async () => {} }

it('returns the original task after a lost creation response and a restart', async () => {
  const first = await core()
  let restarted: Context | undefined
  let closed = false
  try {
    const project = first.projects.create({ orgId: first.orgs.active(), name: 'Receipt board' })
    const draft = { projectId: project.id, name: 'First task', prompt: 'Draft the result' }
    const firstApi = createApi(first, desktop)
    const client = buildApi(async (method, ...args) => {
      await firstApi.handlers[method]!(...args)
      throw new Error('Connection lost after the write')
    }, () => () => {})
    await expect(client.tasks.create(draft, 'client-request-1')).rejects.toThrow('Connection lost')
    const [written] = first.projects.board(project.id)
    expect(written).toMatchObject(draft)
    expect(written).not.toHaveProperty('creationReceipt')
    await first.fiber.dispose()
    closed = true

    restarted = await core()
    const create = createApi(restarted, desktop).handlers['tasks.createOnce']!
    await expect(create(draft, 'client-request-1')).resolves.toMatchObject({ id: written!.id })
    await expect(create({ ...draft, prompt: 'Different details' }, 'client-request-1')).rejects.toThrow('different details')
    expect(restarted.projects.board(project.id)).toHaveLength(1)
    restarted.projects.removeTask(written!.id)
    await expect(create(draft, 'client-request-1')).rejects.toThrow('no longer exists')
    expect(restarted.projects.board(project.id)).toHaveLength(0)
  } finally {
    await restarted?.fiber.dispose()
    if (!closed) await first.fiber.dispose()
  }
})

it('scopes creation requests to the authenticated session and project', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'First board' })
    const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Another board' })
    const draft = { projectId: project.id, name: 'Same fields' }
    const device = (deviceId: string, device: string, scope: 'act' | 'view' = 'act') => createApi(ctx, {
      ...desktop, local: false, scope, deviceId, device,
    }).handlers['tasks.createOnce']!
    const first = await device('phone', 'Display name')(draft, 'same-key') as Task
    await expect(device('phone', 'Renamed')(draft, 'same-key')).resolves.toMatchObject({ id: first.id })
    expect(() => device('phone', 'Renamed', 'view')(draft, 'same-key')).toThrow()
    const anotherDevice = await device('tablet', 'Display name')(draft, 'same-key') as Task
    const anotherProject = await device('phone', 'Display name')({ ...draft, projectId: other.id }, 'same-key') as Task
    expect(new Set([first.id, anotherDevice.id, anotherProject.id]).size).toBe(3)

    const peer = (node: string) => createApi(ctx, { ...desktop, local: false, peer: node }).handlers['tasks.createOnce']!
    const linked = await peer('peer-one')(draft, 'same-key') as Task
    await expect(peer('peer-one')(draft, 'same-key')).resolves.toMatchObject({ id: linked.id })
    await expect(peer('peer-two')(draft, 'same-key')).resolves.not.toMatchObject({ id: linked.id })

    const grant: LinkPermission = { projects: [project.id], agents: ['allowed'], may: ['see state', 'assign tasks'], givenAt: 1, givenBy: 'person', completed: 0 }
    expect(linkCall(ctx, { ...grant, may: ['assign tasks'] }, 'tasks.createOnce', [draft, 'same-key']).allowed).toBe(false)
    expect(linkCall(ctx, grant, 'tasks.createOnce', [{ ...draft, projectId: other.id }, 'same-key']).allowed).toBe(false)
    const read = linkCall(ctx, grant, 'tasks.createOnce', [draft, 'same-key'])
    expect(read.allowed).toBe(true)
    expect(() => read.filter?.({ ...linked, agentId: 'excluded' })).toThrow('unavailable on this link')
  } finally { await ctx.fiber.dispose() }
})

it('keeps MCP assignment rules for new requests and returns an admitted task when its router stops moving work', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Coordinator board' })
    const draft = { projectId: project.id, name: 'Use the router' }
    const create = createApi(ctx, { ...desktop, local: false, scope: 'coordinate', mcp: true, deviceId: 'agent' }).handlers['tasks.createOnce']!
    await expect(create(draft, 'router-request')).rejects.toThrow('This project has no router that moves tasks.')
    expect(ctx.projects.board(project.id)).toHaveLength(0)
    ctx.projects.setRouter(project.id, { nodeId: ctx.nodes.self().id, name: 'Here', moves: true })
    const task = await create(draft, 'router-request') as Task
    ctx.projects.setRouter(project.id, null)
    await expect(create(draft, 'router-request')).resolves.toMatchObject({ id: task.id })
    expect(ctx.projects.board(project.id)).toHaveLength(1)
  } finally { await ctx.fiber.dispose() }
})

it('creates a single linked build when concurrent requests pass admission together', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Linked board' })
    const peer = { id: 'builder-node', name: 'Build computer', url: 'https://builder.test', state: 'online' as const, linkedAt: 0, queued: [] }
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
    vi.spyOn(ctx.nodes, 'names').mockReturnValue({ node: peer.name, agent: 'Builder' })
    let admit!: () => void
    const admitted = new Promise<void>(resolve => { admit = resolve })
    const check = vi.spyOn(ctx.projects, 'checkTaskComputer').mockImplementation(() => admitted)
    vi.spyOn(ctx.nodes, 'call').mockRejectedValue(new Error('Router status is unavailable'))
    const draft = { projectId: project.id, name: 'Build remotely', ownerNode: peer.id, agentId: 'builder' }
    const create = createApi(ctx, desktop).handlers['tasks.createOnce']!
    const first = create(draft, 'overlapping')
    const second = create(draft, 'overlapping')
    expect(check).toHaveBeenCalledTimes(2)
    admit()
    const [a, b] = await Promise.all([first, second]) as Task[]
    expect(a).toMatchObject({ id: b!.id, ownerNode: peer.id })
    expect(ctx.projects.board(project.id)).toHaveLength(1)
    check.mockRejectedValueOnce(new Error('The computer went offline'))
    await expect(create(draft, 'overlapping')).resolves.toMatchObject({ id: a!.id })
    expect(check).toHaveBeenCalledTimes(2)
    await expect(create({ ...draft, name: 'Different' }, 'overlapping')).rejects.toThrow('different details')
  } finally { await ctx.fiber.dispose() }
})

it('refuses unmarked settings from a linked computer and applies the same settings from its window', async () => {
  const host = await core(mkdirSync(join(dataDir, 'host'), { recursive: true })!)
  const peer = await core(mkdirSync(join(dataDir, 'peer'), { recursive: true })!)
  await peer.plugin(Log, { dataDir: peer.db.dataDir })
  try {
    const { id, name } = host.projects.create({ orgId: host.orgs.active(), name: 'Shared board' })
    const author = host.nodes.self()
    const scope = 'project:' + id
    const pull = () => peer.oplog.apply(scope, host.oplog.since(scope, peer.oplog.vector(scope)), author.id)
    peer.projects.adopt({ id, name })
    expect(pull()).toMatchObject({ refused: 0 })
    const before = peer.oplog.get(scope, 'project', id)
    const window = createApi(host, desktop).handlers
    const other = peer.nodes.self().id
    const settings = {
      merger: { nodeId: other, agentId: 'merger', name: 'Merger' },
      router: { nodeId: author.id, name: author.name, moves: false },
      review: 'person', allow: ['npm test'],
      mergeSensitivePaths: ['private/**'], mergeMaxLines: 700, mergeMaxDiff: 80_000, checkMinutes: 15,
      mergeAfterApproval: true, routingOrder: [other, author.id], mergingOrder: [other, author.id],
    }
    const unmarked = host.oplog.write(scope, 'project', id, settings)
    const first = unmarked[0]!
    expect(peer.oplog.apply(scope, [{ ...first, id: first.id + ':window' }], author.id))
      .toMatchObject({ refusedBy: { badSignature: 1 } })
    expect(pull()).toMatchObject({ applied: 0, refusedBy: { unauthorizedField: Object.keys(settings).length } })
    expect(peer.oplog.get(scope, 'project', id)).toEqual(before)
    const entries = (await peer.log.query({ eventPrefix: 'sync.refused_change' })).entries
    expect(entries.map(entry => entry.data)).toEqual(expect.arrayContaining(Object.keys(settings).map(field =>
      expect.objectContaining({ field, author: author.id, count: 1, entityIds: [id] }))))

    await window['projects.setMerger']!(id, settings.merger)
    await window['projects.setRouter']!(id, { here: true, moves: false })
    await window['projects.setReview']!(id, settings.review)
    await window['projects.setAllowed']!(id, settings.allow)
    await window['projects.setMergePolicy']!(id, settings.mergeSensitivePaths, settings.mergeMaxLines, settings.mergeMaxDiff, settings.checkMinutes)
    await window['projects.setMergeAfterApproval']!(id, settings.mergeAfterApproval)
    await window['projects.update']!(id, { routingOrder: settings.routingOrder, mergingOrder: settings.mergingOrder })
    expect(pull()).toMatchObject({ applied: Object.keys(settings).length - 1, waiting: 1, refused: 0, conflicts: 0 })
    const { allow, ...otherSettings } = settings
    expect(peer.oplog.get(scope, 'project', id)).toMatchObject(otherSettings)
    expect(peer.oplog.get(scope, 'project', id)).not.toHaveProperty('allow')
    const held = peer.oplog.heldReach(new Set())
    expect(held).toMatchObject({ field: 'allow', change: { commands: allow } })
    peer.oplog.answerReach(held!.id, true)
    peer.oplog.approveReachCommands(scope, commands => peer.projects.decideAllowed(id, commands, true))
    expect(peer.oplog.get(scope, 'project', id)).toMatchObject(settings)
    expect(peer.projects.project(id)?.allow).toEqual(allow)
  } finally {
    await peer.fiber.dispose()
    await host.fiber.dispose()
  }
})

it('applies approval fields only with signed window provenance, even through a relay', async () => {
  const computers = await Promise.all(['host', 'relay', 'peer'].map(dir => core(mkdirSync(join(dataDir, dir), { recursive: true })!)))
  const [host, relay, peer] = computers as [Context, Context, Context]
  try {
    const { id } = host.projects.create({ orgId: host.orgs.active(), name: 'Shared board' })
    const author = host.nodes.self().id
    const task = host.projects.createTask({ projectId: id, name: 'Review this', ownerNode: author })
    const scope = 'project:' + id
    const pull = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)), from.nodes.self().id)
    expect(pull(host, relay)).toMatchObject({ refused: 0 })
    expect(pull(relay, peer)).toMatchObject({ refused: 0 })
    const approval = { approvalBy: 'person', reviewNotice: PERSON_APPROVED, mergeApproval: { at: Date.now() } }
    host.oplog.write(scope, 'task', task.id, approval)
    expect(pull(host, relay)).toMatchObject({ refusedBy: { unauthorizedField: 3 } })
    expect(pull(relay, peer)).toMatchObject({ refusedBy: { unauthorizedField: 3 } })
    for (const key of Object.keys(approval)) expect(peer.oplog.get(scope, 'task', task.id)).not.toHaveProperty(key)

    await host.oplog.approveAtWindow(task.id, async () => {
      await Promise.resolve()
      host.oplog.write(scope, 'task', task.id, approval)
    })
    expect(pull(host, relay)).toMatchObject({ applied: 3, refused: 0 })
    expect(pull(relay, peer)).toMatchObject({ applied: 3, refused: 0 })
    expect(peer.oplog.get(scope, 'task', task.id)).toMatchObject(approval)
    host.oplog.write(scope, 'task', task.id, { approvalBy: null, mergeApproval: null })
    expect(pull(host, relay)).toMatchObject({ applied: 2, refused: 0 })
  } finally {
    await Promise.all(computers.map(computer => computer.fiber.dispose()))
  }
})

it.each([
  { setting: 'local name', change: (ctx: Context, id: string) => ctx.projects.update(id, { name: 'Updated' }) },
  { setting: 'shared merge policy', change: (ctx: Context, id: string) => ctx.projects.setMergeAfterApproval(id, true) },
])('starts project change timers outside the active task step for $setting', async ({ change }) => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const seen = new Promise<ReturnType<typeof currentTaskStep>>(resolve => {
      ctx.on('projects/changed', () => { setTimeout(() => resolve(currentTaskStep()), 0) })
    })
    await withTaskStep('X', 'build', () => dataDir, async () => {
      expect(currentTaskStep()?.taskId).toBe('X')
      change(ctx, project.id)
      expect(await seen).toBeUndefined()
    })
  } finally { await ctx.fiber.dispose() }
})

it('confirms a peer folder on the second check when the peer takes seven seconds to answer', async () => {
  const ctx = await core()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(() =>
      new Promise(resolve => { setTimeout(() => resolve(true), 7_000) }))
    const ready = vi.fn()
    const check = ctx.projects.computerFolderReady(project.id, 'peer').then(ready)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(call).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(6_999)
    expect(ready).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await check
    expect(ready).toHaveBeenCalledWith(true)
  } finally {
    vi.useRealTimers()
    await ctx.fiber.dispose()
  }
})

it('keeps a pass snapshot stable and publishes its writes together', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const first = ctx.projects.createTask({ projectId: project.id, name: 'First' })
    const second = ctx.projects.createTask({ projectId: project.id, name: 'Second' })
    const capture = ctx.projects.boardSnapshot().get(project.id)!
    const notice = vi.fn()
    ctx.on('board/changed', notice)
    let resume!: () => void
    const gate = new Promise<void>(resolve => { resume = resolve })
    const pass = ctx.projects.batchBoardChanges(async () => {
      ctx.projects.record(first.id, { waitNotice: 'Waiting' })
      await gate
      ctx.projects.record(first.id, { reviewNotice: 'Review' })
    })
    try {
      expect(ctx.projects.currentBoardTask(project.id, first.id)?.waitNotice).toBe('Waiting')
      expect(capture.byId.get(first.id)?.waitNotice).toBeUndefined()
      expect(notice).not.toHaveBeenCalled()
      ctx.projects.record(second.id, { waitNotice: 'Another wait' })
      expect(notice).toHaveBeenCalledOnce()
    } finally {
      resume()
      await pass
    }
    expect(notice).toHaveBeenCalledTimes(2)
    expect(notice.mock.calls[1]?.[0].changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: first.id, fields: expect.arrayContaining(['waitNotice']) }),
      expect.objectContaining({ id: first.id, fields: expect.arrayContaining(['reviewNotice']) }),
    ]))
  } finally { await ctx.fiber.dispose() }
})

it('saves both default takeover orders when creating a project', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const first = [ctx.nodes.self().id]
    const expected = { routingOrder: first, mergingOrder: first }
    expect(project).toMatchObject(expected)
    expect(ctx.oplog.get(`project:${project.id}`, 'project', project.id)).toMatchObject(expected)
  } finally { await ctx.fiber.dispose() }
})

it('claims a review after 30 minutes without renewal and preserves authenticated review requests across sync', async () => {
  const owner = await core(mkdirSync(join(dataDir, 'owner'), { recursive: true })!)
  const backup = await core(mkdirSync(join(dataDir, 'backup'), { recursive: true })!)
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const ownerId = owner.nodes.self().id
    const backupId = backup.nodes.self().id
    for (const [host, peer] of [[owner, backup], [backup, owner]] as const) {
      const peerId = peer.nodes.self().id
      writeFileSync(join(host.db.dataDir!, 'devices.json'), JSON.stringify([{ nodeId: peerId, key: peer.nodes.key!.jwk }]))
      vi.spyOn(host.nodes, 'takesOplogCheckpointsFrom').mockImplementation(id => id === peerId)
    }
    const project = owner.projects.create({ orgId: owner.orgs.active(), name: 'Shared board' })
    const scope = `project:${project.id}`
    const sync = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
    owner.projects.setReview(project.id, 'reviewer')
    backup.projects.adopt(project)
    sync(backup, owner)
    const task = owner.projects.createTask({ projectId: project.id, name: 'Keep my history', status: 'In progress', ownerNode: ownerId })
    const renewedAt = Date.now()
    owner.oplog.write(scope, 'task', task.id, {
      [TASK_LEASE]: { ...taskLease(ownerId, task.ownerCounter!, renewedAt), expiresAt: renewedAt + 5 * 60_000 },
    })
    owner.projects.record(task.id, { status: 'Review', reviewNotice: 'Review was interrupted.' })
    const original: ReviewRecord = {
      id: 'original-review', projectId: project.id, taskId: task.id, source: 'source', prompt: 'Original review evidence',
      agentId: 'agent', agentName: 'Reviewer', nodeId: ownerId, nodeName: 'Owner', round: 1,
      createdAt: Date.now(), state: 'queued', note: '',
    }
    owner.projects.createReview(original)
    owner.projects.recordReview(original, { state: 'failed', note: 'Review was interrupted.', finishedAt: Date.now() })
    sync(owner, backup)
    const snapshot = backup.projects.task(task.id)!
    const next = { ...original, id: 'backup-review', prompt: 'Backup review evidence', nodeId: backupId, nodeName: 'Backup' }
    expect(() => backup.projects.createReview(next)).toThrow('Only the task owner')
    expect(backup.projects.claimReviewRepair(snapshot, { reviewNotice: null })).toBe(false)
    vi.setSystemTime(renewedAt + 10 * 60_000)
    expect(backup.projects.claimReviewRepair(snapshot, { reviewNotice: null })).toBe(false)
    expect(backup.projects.task(task.id)).toEqual(snapshot)
    vi.setSystemTime(renewedAt + TASK_LEASE_TAKEOVER_MS - 1)
    expect(backup.projects.claimReviewRepair(snapshot, { reviewNotice: null })).toBe(false)
    vi.setSystemTime(renewedAt + TASK_LEASE_TAKEOVER_MS)
    expect(backup.projects.claimReviewRepair(snapshot, { reviewNotice: null })).toBe(true)
    expect(backup.oplog.get(scope, 'task', task.id, TASK_LEASE)?.[TASK_LEASE]).toMatchObject({
      ownerNode: backupId, counter: task.ownerCounter! + 1, renewedAt: Date.now(),
    })
    backup.projects.createReview(next)
    owner.projects.createReview({ ...original, id: 'stale-review', createdAt: Date.now() })
    sync(owner, backup)
    sync(backup, owner)
    for (const computer of [owner, backup]) {
      const reviews = computer.projects.reviews(project.id)
      expect(reviews).toHaveLength(2)
      expect(reviews).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: original.id, prompt: original.prompt, state: 'failed', note: 'Review was interrupted.' }),
        expect.objectContaining({ id: next.id, prompt: next.prompt, state: 'queued' }),
      ]))
    }
  } finally {
    await owner.fiber.dispose()
    await backup.fiber.dispose()
    vi.useRealTimers()
  }
})

it('appends a joining computer to both orders without disturbing a concurrent reorder', async () => {
  const computer = (name: string) => core(mkdirSync(join(dataDir, name), { recursive: true })!)
  const [host, first, joining] = await Promise.all([computer('host'), computer('first'), computer('joining')])
  try {
    const project = host.projects.create({ orgId: host.orgs.active(), name: 'Runtime' })
    const scope = `project:${project.id}`
    const sync = (from: Context, to: Context) => to.oplog.apply(scope, from.oplog.since(scope, to.oplog.vector(scope)))
    const hostId = host.nodes.self().id
    const firstId = first.nodes.self().id
    const joiningId = joining.nodes.self().id
    first.projects.adopt(project)
    sync(first, host)
    expect(host.projects.project(project.id)).toMatchObject({ routingOrder: [hostId, firstId], mergingOrder: [hostId, firstId] })
    sync(host, first)

    joining.projects.adopt({ id: project.id, name: project.name })
    host.projects.update(project.id, { routingOrder: [firstId, hostId], mergingOrder: [hostId, firstId] })
    sync(joining, host)
    sync(host, joining)
    sync(host, first)
    const expected = { routingOrder: [firstId, hostId, joiningId], mergingOrder: [hostId, firstId, joiningId] }
    for (const ctx of [host, first, joining]) {
      expect(ctx.projects.project(project.id)).toMatchObject(expected)
      expect(ctx.oplog.conflicts(scope)).toEqual([])
    }
    expect(joining.projects.adopt(project)).toMatchObject(expected)
  } finally {
    await Promise.all([host, first, joining].map(ctx => ctx.fiber.dispose()))
  }
})

it('defaults takeover orders for older projects from their roles and shared builder slots', async () => {
  const id = 'legacy-takeover'
  const computer = (name: string) => {
    const folder = mkdirSync(join(dataDir, name), { recursive: true })!
    writeFileSync(join(folder, 'projects.json'), JSON.stringify([{ id, orgId: 'old', name: 'Runtime', createdAt: 1 }]))
    return core(folder)
  }
  const [host, merger, small, large] = await Promise.all([computer('host'), computer('merger'), computer('small'), computer('large')])
  const computers = [host, merger, small, large] as const
  try {
    const project = host.projects.project(id)!
    const scope = `project:${project.id}`
    const routerId = host.nodes.self().id
    const mergerId = merger.nodes.self().id
    const smallId = small.nodes.self().id
    const largeId = large.nodes.self().id
    for (const [ctx, limit] of [[host, 1], [merger, 2], [small, 3], [large, 7]] as const) {
      let setting: BuilderLimit = limit
      ctx.provide('work', {
        getBuilderLimit: () => setting,
        setBuilderLimit: (next: BuilderLimit) => {
          setting = next
          return next
        },
      } as Context['work'])
      await vi.waitFor(() => expect(ctx.oplog.get(scope, 'takeover-computer', ctx.nodes.self().id)?.slots).toBe(limit))
      if (ctx !== host) host.oplog.apply(scope, ctx.oplog.since(scope, host.oplog.vector(scope)))
    }
    host.projects.setRouter(project.id, { nodeId: routerId, name: 'Router' })
    host.projects.setMerger(project.id, { nodeId: mergerId, name: 'Merger', agentId: 'merger' })
    expect(host.oplog.get(scope, 'project', project.id)).not.toHaveProperty('routingOrder')
    expect(host.oplog.get(scope, 'project', project.id)).not.toHaveProperty('mergingOrder')
    const expected = { routingOrder: [routerId, mergerId, largeId, smallId], mergingOrder: [mergerId, routerId, largeId, smallId] }
    expect(host.projects.project(project.id)).toMatchObject(expected)
    large.oplog.apply(scope, host.oplog.since(scope, large.oplog.vector(scope)))
    expect(large.projects.project(project.id)).toMatchObject(expected)

    host.projects.setMerger(project.id, undefined)
    const withoutMerger = [routerId, largeId, smallId, mergerId]
    expect(host.projects.project(project.id)).toMatchObject({ routingOrder: withoutMerger, mergingOrder: withoutMerger })

    const { handlers } = createApi(small, desktop)
    expect(await handlers['nodes.setBuilderLimit']!(7)).toBe(7)
    host.oplog.apply(scope, small.oplog.since(scope, host.oplog.vector(scope)))
    const tied = [routerId, ...[smallId, largeId].sort(), mergerId]
    expect(host.projects.project(project.id)).toMatchObject({ routingOrder: tied, mergingOrder: tied })
  } finally {
    await Promise.all(computers.map(ctx => ctx.fiber.dispose()))
  }
})

it('saves both takeover orders through the project API and retains them after sync', async () => {
  const host = await core()
  const peer = await core(mkdirSync(join(dataDir, 'peer'), { recursive: true })!)
  try {
    const project = host.projects.create({ orgId: host.orgs.active(), name: 'Runtime' })
    const scope = `project:${project.id}`
    peer.projects.adopt(project)
    peer.oplog.apply(scope, host.oplog.since(scope, {}))
    const { handlers } = createApi(host, desktop)
    const client = buildApi(async <T>(method: string, ...args: unknown[]) => await handlers[method]!(...args) as T, () => () => {})
    const hostId = host.nodes.self().id
    const peerId = peer.nodes.self().id
    const orders = { routingOrder: [peerId, hostId], mergingOrder: [hostId, peerId] }
    expect(await client.projects.update(project.id, orders)).toMatchObject(orders)
    expect(await client.projects.list()).toEqual([expect.objectContaining(orders)])

    const changed = vi.fn()
    peer.on('projects/changed', changed)
    peer.oplog.apply(scope, host.oplog.since(scope, peer.oplog.vector(scope)))
    expect(peer.projects.project(project.id)).toMatchObject(orders)
    expect(changed).toHaveBeenCalledWith([expect.objectContaining(orders)])

    const routingOrder = [hostId, peerId]
    expect(await client.projects.update(project.id, { routingOrder })).toMatchObject({ ...orders, routingOrder })
    await expect(client.projects.update(project.id, { mergingOrder: [hostId, hostId] })).rejects.toThrow('once')
    expect(host.projects.project(project.id)).toMatchObject({ ...orders, routingOrder })
  } finally {
    await peer.fiber.dispose()
    await host.fiber.dispose()
  }
})

it('uses the shared first-cycle date when capacity is published before board sync', async () => {
  const host = await core()
  const peerData = mkdirSync(join(dataDir, 'peer'), { recursive: true })!
  let peer = await core(peerData)
  try {
    const project = host.projects.create({ orgId: host.orgs.active(), name: 'Runtime' })
    const scope = `project:${project.id}`
    const first = `${project.id}:cycle:1`
    peer.provide('work', { getBuilderLimit: () => 3 } as Context['work'])
    peer.projects.adopt({ id: project.id, name: project.name })
    await vi.waitFor(() => expect(peer.oplog.get(scope, 'takeover-computer', peer.nodes.self().id)?.slots).toBe(3))
    expect(peer.projects.cycles(project.id)).toEqual([])

    await peer.fiber.dispose()
    peer = await core(peerData)
    expect(peer.projects.createTask({ projectId: project.id, name: 'Work before sync' }).cycleId).toBe(first)
    expect(peer.projects.cycles(project.id)).toEqual([])

    peer.oplog.apply(scope, host.oplog.since(scope, peer.oplog.vector(scope)))
    host.oplog.apply(scope, peer.oplog.since(scope, host.oplog.vector(scope)))
    expect(peer.projects.cycles(project.id)).toEqual([{ id: first, number: 1, startedAt: project.createdAt }])
    expect(host.oplog.conflicts(scope)).toEqual([])
    expect(peer.oplog.conflicts(scope)).toEqual([])
  } finally {
    await peer.fiber.dispose()
    await host.fiber.dispose()
  }
})

it('keeps an existing plain project folder ready only on its host', async () => {
  const host = await core()
  const peerData = mkdirSync(join(dataDir, 'peer'), { recursive: true })!
  const peer = await core(peerData)
  try {
    const folder = mkdirSync(join(dataDir, 'designs'), { recursive: true })!
    const project = host.projects.create({ orgId: host.orgs.active(), name: 'Designs' })
    host.projects.setFolder(project.id, folder)
    const scope = `project:${project.id}`
    const hostId = host.nodes.self().id
    expect(host.projects.readyFolder(project.id)).toEqual({ path: realpathSync(folder) })
    expect(host.projects.readyFolder(project.id, 'a-repository-origin')).toBeUndefined()
    peer.projects.adopt(project)
    peer.oplog.apply(scope, host.oplog.since(scope, {}))
    peer.projects.setFolder(project.id, peerData)
    expect(peer.projects.readyFolder(project.id)).toBeUndefined()
    expect(peer.projects.folderWait(project.id)).toBe(PLAIN_FOLDER_ELSEWHERE)
    vi.spyOn(host.nodes, 'call').mockResolvedValue(true)
    expect(await host.projects.computerFolderReady(project.id, peer.nodes.self().id)).toBe(false)
    expect(host.nodes.call).not.toHaveBeenCalled()
    rmSync(folder, { recursive: true })
    expect(host.projects.readyFolder(project.id)).toBeUndefined()
    expect(host.projects.project(project.id)?.plainFolderHost).toBe(hostId)
  } finally {
    await peer.fiber.dispose()
    await host.fiber.dispose()
  }
})

it('recognizes a plain folder configured before folder owners were recorded', async () => {
  writeFileSync(join(dataDir, 'projects.json'), JSON.stringify([
    { id: 'legacy-folder', orgId: 'old', name: 'Notes', folder: dataDir, createdAt: 1, updatedAt: 1 },
  ]))
  const ctx = await core()
  try {
    expect(ctx.projects.readyFolder('legacy-folder')).toEqual({ path: realpathSync(dataDir) })
  } finally { await ctx.fiber.dispose() }
})

it('keeps originless Git ready on its host, including saved folders, and refuses a linked copy', async () => {
  const folder = testCheckout(dataDir)
  execFileSync('git', ['remote', 'remove', 'origin'], { cwd: folder })
  writeFileSync(join(dataDir, 'projects.json'), JSON.stringify([
    { id: 'legacy-git', orgId: 'old', name: 'Local Git', folder, createdAt: 1, updatedAt: 1 },
  ]))
  const host = await core()
  const peerData = mkdirSync(join(dataDir, 'peer'), { recursive: true })!
  const peer = await core(peerData)
  try {
    const project = host.projects.project('legacy-git')!
    const scope = 'project:' + project.id
    expect(host.projects.readyFolder(project.id)).toEqual({ path: realpathSync(folder), common: realpathSync(join(folder, '.git')) })
    expect(host.projects.folderOrigin(project.id)).toBeUndefined()
    expect(project.plainFolderHost).toBe(host.nodes.self().id)
    expect(JSON.stringify(host.oplog.since(scope, {}))).not.toContain(folder)
    expect(await host.projects.checkRoutingFolder(project.id, new AbortController().signal)).toBe(true)
    const copy = testCheckout(peerData)
    execFileSync('git', ['remote', 'remove', 'origin'], { cwd: copy })
    peer.projects.adopt(project)
    peer.oplog.apply(scope, host.oplog.since(scope, {}))
    peer.projects.setFolder(project.id, copy)
    expect(peer.projects.readyFolder(project.id)).toBeUndefined()
    expect(await peer.projects.checkRoutingFolder(project.id, new AbortController().signal)).toBe(false)
    const call = vi.spyOn(host.nodes, 'call').mockResolvedValue(true)
    expect(await host.projects.computerFolderReady(project.id, peer.nodes.self().id)).toBe(false)
    expect(call).not.toHaveBeenCalled()
    execFileSync('git', ['config', 'remote.origin.pushurl', 'https://example.invalid/unused'], { cwd: folder })
    expect(host.projects.readyFolder(project.id)).toBeUndefined()
    execFileSync('git', ['config', 'remote.origin.url', '-unsupported'], { cwd: folder })
    expect(host.projects.readyFolder(project.id)).toBeUndefined()
  } finally {
    await peer.fiber.dispose()
    await host.fiber.dispose()
  }
})

it('does not admit bare, uncommitted or invalid Git layouts as local project folders', async () => {
  const ctx = await core()
  try {
    const bare = mkdirSync(join(dataDir, 'bare'), { recursive: true })!
    const uncommitted = mkdirSync(join(dataDir, 'uncommitted'), { recursive: true })!
    const invalid = mkdirSync(join(dataDir, 'invalid'), { recursive: true })!
    execFileSync('git', ['init', '-q', '--bare'], { cwd: bare })
    execFileSync('git', ['init', '-q'], { cwd: uncommitted })
    writeFileSync(join(invalid, '.git'), 'Not a Git directory reference')
    for (const folder of [bare, uncommitted, invalid]) {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Git layout' })
      ctx.projects.setFolder(project.id, folder)
      expect(ctx.projects.readyFolder(project.id)).toBeUndefined()
      expect(ctx.projects.project(project.id)?.plainFolderHost).toBeUndefined()
    }
  } finally { await ctx.fiber.dispose() }
})

it('requires the established origin for repository project folders', async () => {
  const ctx = await core()
  try {
    const repo = testCheckout(dataDir)
    const wrong = testCheckout(dataDir, join(dataDir, 'other'))
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Repository' })
    ctx.projects.setFolder(project.id, repo)
    const origin = ctx.projects.folderOrigin(project.id)
    expect(origin).toBeDefined()
    expect(ctx.projects.readyFolder(project.id, origin)).toMatchObject({ path: repo, common: expect.any(String) })
    expect(ctx.projects.readyFolder(project.id, 'another-origin')).toBeUndefined()
    ctx.projects.setFolder(project.id, wrong)
    expect(ctx.projects.readyFolder(project.id)).toBeUndefined()
    ctx.projects.setFolder(project.id, dataDir)
    expect(ctx.projects.readyFolder(project.id)).toBeUndefined()
    expect(ctx.projects.folderOrigin(project.id)).toBe(origin)
  } finally { await ctx.fiber.dispose() }
})

function splitFixture(ctx: Context, folder?: string) {
  const orgId = ctx.orgs.active()
  const { id: projectId } = ctx.projects.create({ orgId, name: 'Split project' })
  if (folder) ctx.projects.setFolder(projectId, folder)
  const outside = ctx.projects.create({ orgId, name: 'Other project' })
  const scope = `project:${projectId}`
  const columns: BoardColumn[] = [
    { id: 'plan', label: 'Plan', kind: 'plan', seat: 'planner' },
    { id: 'build', label: 'Build', kind: 'build', seat: 'builder' },
    { id: 'review', label: 'Review', kind: 'review', seat: 'reviewer' },
    { id: 'approve', label: 'Approve', kind: 'approve' },
    { id: 'done', label: 'Done', kind: 'done' },
  ]
  ctx.oplog.write(scope, 'project', projectId, {
    desk: { id: 'test', version: 1, name: 'Test', descriptor: { columns } },
    boardColumnsEnabled: true,
  })
  const parent = ctx.projects.createTask({ projectId, name: 'Prerequisite' })
  const external = ctx.projects.createTask({ projectId: outside.id, name: 'External prerequisite' })
  const original = ctx.projects.createTask({
    projectId, name: 'Original', prompt: 'Original request', priority: 'High', parents: [parent.id],
    files: ['src/first.ts', 'src/second.ts', 'src/final.ts'],
    outsideWaits: [{ projectId: outside.id, task: external.id }],
  })
  const dependent = ctx.projects.createTask({ projectId, name: 'Dependent', parents: [original.id] })
  const running = {
    state: 'running', request: original.prompt, attemptId: 'split-attempt',
    revision: ctx.projects.planningRevision(original),
  } as const
  const slices = [
    { name: 'First', prompt: 'Build first', acceptance: 'Check first', files: ['src/first.ts'] },
    { name: 'Second', prompt: 'Build second', acceptance: 'Check second', files: ['src/second.ts'] },
    { name: 'Final', prompt: 'Build final', acceptance: 'Check final', files: ['src/final.ts'] },
  ]
  ctx.projects.recordTaskPlanning(original.id, undefined, running)
  ctx.projects.recordTaskPlanning(original.id, running, { ...running, state: 'split', slices })
  const confirm = (attempt: string = running.attemptId, revision = running.revision) =>
    ctx.projects.confirmTaskSplit(original.id, attempt, revision, { kind: 'person' })
  return { projectId, scope, columns, original, parent, dependent, slices, confirm }
}

it('confirms an ordered split while preserving the final card and its dependent tasks', async () => {
  const ctx = await core()
  try {
    const { projectId, columns, original, parent, dependent, slices, confirm } = splitFixture(ctx)
    expect(() => confirm('older-attempt')).toThrow('out of date')
    expect(() => confirm(undefined, 'older-revision')).toThrow('out of date')
    const final = confirm()
    const second = ctx.projects.task(final.parents![0]!)!
    const first = ctx.projects.task(second.parents![0]!)!
    expect(final).toMatchObject({ id: original.id, code: original.code, cycleId: original.cycleId })
    expect(first.parents).toEqual([parent.id])
    expect(first.outsideWaits).toEqual(original.outsideWaits)
    expect(second.outsideWaits).toBeUndefined()
    expect(final.outsideWaits).toBeUndefined()
    expect(ctx.projects.task(dependent.id)?.parents).toEqual([original.id])
    for (const [index, card] of [first, second, final].entries()) {
      const { name, ...brief } = slices[index]!
      expect(card).toMatchObject({ name, prompt: brief.prompt, acceptance: brief.acceptance, priority: 'High',
        planning: { state: 'accepted', request: original.prompt, brief } })
      expect(card.files ?? []).toEqual(brief.files)
      expect(resolveBoardColumn(card, columns).kind).toBe('build')
    }
    expect(() => confirm()).toThrow('already confirmed')
    expect(ctx.projects.board(projectId)).toHaveLength(5)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('rejects a split whose original inputs changed or whose waits would form a cycle', async () => {
  const ctx = await core()
  try {
    const { projectId, scope, original, parent, confirm } = splitFixture(ctx)
    ctx.oplog.write(scope, 'task', parent.id, { parents: [original.id] })
    expect(() => confirm()).toThrow('dependency cycle')
    ctx.projects.updateTask(original.id, { prompt: 'Changed request' })
    expect(() => confirm()).toThrow('out of date')
    expect(ctx.projects.board(projectId)).toHaveLength(3)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('shows code-derived files in the split proposal and carries them into Build', async () => {
  const ctx = await core()
  try {
    mkdirSync(join(dataDir, 'src'))
    writeFileSync(join(dataDir, 'src', 'first.ts'), 'export type First = { value: string }')
    writeFileSync(join(dataDir, 'src', 'caller.ts'), 'import type { First } from "./first"')
    const { original, confirm } = splitFixture(ctx, dataDir)
    const proposal = ctx.projects.task(original.id)!.planning
    const files = ['src/first.ts', 'src/caller.ts']
    expect(proposal).toMatchObject({ state: 'split', slices: [expect.objectContaining({ files }), expect.anything(), expect.anything()] })
    const final = confirm()
    const second = ctx.projects.task(final.parents![0]!)!
    expect(ctx.projects.task(second.parents![0]!)?.files).toEqual(files)
  } finally { await ctx.fiber.dispose() }
})

it('rejects split evidence with a missing or widened file scope', async () => {
  const ctx = await core()
  try {
    const { projectId, scope, original, slices, confirm } = splitFixture(ctx)
    const proposal = ctx.projects.task(original.id)!.planning
    for (const files of [[], ['src/unplanned.ts']]) {
      ctx.oplog.write(scope, 'task', original.id, {
        planning: { ...proposal, slices: [{ ...slices[0], files }, ...slices.slice(1)] },
      })
      expect(() => confirm()).toThrow('file scope')
    }
    expect(ctx.projects.board(projectId)).toHaveLength(3)
  } finally {
    await ctx.fiber.dispose()
  }
})

it('rolls back split writes on failure and uses the same child IDs on retry', async () => {
  const ctx = await core()
  try {
    const { projectId, scope, original, confirm } = splitFixture(ctx)
    const before = ctx.projects.board(projectId)
    const vector = ctx.oplog.vector(scope)
    const written: string[] = []
    const write = ctx.oplog.write.bind(ctx.oplog)
    const mock = vi.spyOn(ctx.oplog, 'write').mockImplementation((...args) => {
      const [, entity, id, fields] = args
      if (entity === 'task' && fields.planning) {
        if (id === original.id) throw new Error('final write failed')
        written.push(id)
      }
      return write(...args)
    })
    try {
      expect(() => confirm()).toThrow('final write failed')
      expect(ctx.oplog.vector(scope)).toEqual(vector)
      expect(ctx.projects.board(projectId)).toEqual(before)
      expect(written).toHaveLength(2)
    } finally {
      mock.mockRestore()
    }
    const final = confirm()
    expect(final.parents).toEqual([written[1]])
    expect(ctx.projects.task(written[1]!)?.parents).toEqual([written[0]])
  } finally {
    await ctx.fiber.dispose()
  }
})

it('stages evidence writes and requires workflow actions once explicitly activated', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const projectId = project.id
    const scope = `project:${projectId}`
    const self = ctx.nodes.self()
    const columns: BoardColumn[] = [
      { id: 'plan', label: 'Plan', kind: 'plan', seat: 'planner' },
      { id: 'build', label: 'Build', kind: 'build', seat: 'builder' },
      { id: 'review', label: 'Review', kind: 'review', seat: 'reviewer' },
      { id: 'approve', label: 'Approve', kind: 'approve' },
      { id: 'done', label: 'Done', kind: 'done' },
    ]
    ctx.oplog.write(scope, 'project', projectId, {
      desk: { id: 'test', version: 1, name: 'Test', descriptor: { columns } },
      team: [{ seat: 'reviewer', role: 'reviewer', agentId: 'review-agent', agentName: 'Reviewer', nodeId: self.id }],
    })
    const draft = { projectId, name: 'Change', prompt: 'Original request' }
    const reviewing = ctx.projects.createTask({ ...draft, status: 'Review', ownerNode: self.id })
    expect(ctx.projects.boardColumns(projectId)).toBeUndefined()
    expect(ctx.projects.updateTask(reviewing.id, { status: 'Done' }).status).toBe('Done')
    ctx.projects.updateTask(reviewing.id, { status: 'Review' })
    ctx.oplog.write(scope, 'project', projectId, { boardColumnsEnabled: true })
    expect(ctx.projects.boardColumns(projectId)).toEqual(columns)
    expect(() => ctx.projects.setReview(projectId, 'person')).toThrow('assigned reviewer')
    expect(() => ctx.projects.setMergeAfterApproval(projectId, true)).toThrow('a person')
    expect(ctx.projects.setReview(projectId, 'reviewer').review).toBe('reviewer')
    expect(ctx.projects.setMergeAfterApproval(projectId, false).mergeAfterApproval).toBe(false)
    for (const status of ['In progress', 'Review', 'Done'] as const) {
      expect(() => ctx.projects.createTask({ ...draft, status })).toThrow('entry column')
    }
    expect(() => ctx.projects.createTask({ ...draft, ownerNode: self.id })).toThrow('assigned seats')

    const task = ctx.projects.createTask(draft)
    expect(resolveBoardColumn(task, columns).kind).toBe('plan')
    expect(() => ctx.projects.updateTask(task.id, { status: 'Review' })).toThrow('workflow actions')
    expect(() => ctx.projects.updateTask(task.id, { ownerNode: self.id })).toThrow('workflow actions')
    expect(() => ctx.projects.record(task.id, { status: 'In progress' })).toThrow('workflow actions')
    expect(() => ctx.projects.recordBuild(task.id, { status: 'In progress' })).toThrow('unavailable to the builder seat')
    expect(() => ctx.projects.decide(task.id, { approval: true })).toThrow('workflow actions')
    const running = { state: 'running', request: draft.prompt, attemptId: 'plan-1', revision: ctx.projects.planningRevision(task) } satisfies TaskPlanning
    ctx.projects.recordTaskPlanning(task.id, undefined, running)
    const accepted = { ...running, state: 'accepted', brief: { prompt: 'Build brief', acceptance: 'Test it', files: ['src/app.ts'] } } satisfies TaskPlanning
    const edited = ctx.projects.updateTask(task.id, { acceptance: 'New requirement' })
    expect(() => ctx.projects.recordTaskPlanning(task.id, running, accepted)).toThrow('out of date')
    expect(() => ctx.projects.recordTaskPlanning(task.id, undefined, running)).toThrow('out of date')
    const retry = { ...running, attemptId: 'plan-2', revision: ctx.projects.planningRevision(edited) }
    ctx.projects.recordTaskPlanning(task.id, undefined, retry)
    expect(() => ctx.projects.recordTaskPlanning(task.id, retry, accepted)).toThrow('out of date')
    const result = ctx.projects.recordTaskPlanning(task.id, retry, { ...accepted, ...retry, state: 'accepted' })
    expect(result).toMatchObject({ prompt: 'Build brief', acceptance: 'Test it', files: ['src/app.ts'], planning: { state: 'accepted', request: draft.prompt } })
    expect(resolveBoardColumn(result, columns).kind).toBe('build')
    expect(() => ctx.projects.recordBuild(task.id, { status: 'In progress' })).toThrow('unavailable to the builder seat')
    expect(() => ctx.projects.updateTask(task.id, { files: ['other.ts'] })).toThrow('inputs are locked')
    expect(ctx.projects.updateTask(task.id, { priority: 'High' }).priority).toBe('High')

    const submitted = ctx.projects.task(reviewing.id)!
    const at = Date.now()
    const source = reviewSource(submitted)
    const review = { taskId: submitted.id, nodeId: self.id, state: 'approved', source, finishedAt: at }
    ctx.oplog.write(scope, 'review', 'wrong-seat', { ...review, agentId: 'other' })
    ctx.oplog.write(scope, 'review', 'stale', { ...review, agentId: 'review-agent', source: 'older submission' })
    ctx.oplog.write(scope, 'review', 'current', { ...review, agentId: 'review-agent' })
    expect(() => ctx.projects.recordTaskReviewApproval(submitted.id, 'wrong-seat')).toThrow('assigned reviewer')
    expect(() => ctx.projects.recordTaskReviewApproval(submitted.id, 'stale')).toThrow('current approval')
    expect(() => ctx.projects.recordTaskReviewApproval(submitted.id, 'current')).toThrow('current approval')
    ctx.projects.record(submitted.id, { reviewAttempt: 'current' })
    const parked = ctx.projects.recordTaskReviewApproval(submitted.id, 'current')
    expect(parked.status).toBe('Review')
    expect(parked.reviewAttempt).toBeUndefined()
    expect(resolveBoardColumn(parked, columns).kind).toBe('approve')
    const changed = ctx.projects.record(submitted.id, { result: 'Replaced work' })
    expect(changed).not.toHaveProperty('reviewApproval')
    expect(resolveBoardColumn(changed, columns).kind).toBe('review')
  } finally { await ctx.fiber.dispose() }
})

const agent = { role: 'researcher', runtime: 'free', model: '', instructions: '' }

describe('changing only the task agent', () => {
  const peer = { id: 'omarchy', name: 'Omarchy', url: 'https://omarchy.test', state: 'online' as const, linkedAt: 0, queued: [] }

  it.each([
    ['router status', 'Backlog'],
    ['cached agents', 'Backlog'],
    ['router status', 'In progress'],
  ] as const)('keeps the linked computer using %s when the task is in %s', async (source, taskStatus) => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
      const remoteAgent = { ...agent, role: 'builder', id: 'codex-2', name: 'Codex 2' }
      const status: RouterStatus = {
        version: ROUTING_VERSION, at: Date.now(), nodeId: peer.id, name: peer.name, stopped: false,
        updating: false, updatePending: false, takes: true, limit: 2, working: 0, queued: 0,
        builders: [{ ...remoteAgent, free: true }], projects: { [project.id]: { folder: true, held: false, builders: [remoteAgent.id] } },
      }
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
      const call = vi.spyOn(ctx.nodes, 'call').mockImplementation(async (_id, method) => {
        if (method === 'projects.folderReady') return true
        if (source === 'router status') return status
        throw new Error('The router is off on this computer.')
      })
      if (source === 'cached agents') {
        vi.spyOn(ctx.nodes, 'knownBots').mockReturnValue([{ ...remoteAgent, avatar: 1, createdAt: 0 }])
        vi.spyOn(ctx.nodes, 'names').mockReturnValue({ node: peer.name, agent: remoteAgent.name })
      }
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', status: taskStatus, ownerNode: peer.id, agentId: 'codex-3' })
      const api = createApi(ctx, { ...desktop, local: false, scope: 'coordinate' }).handlers

      await expect(api['tasks.update']!(task.code, { agentId: remoteAgent.id }, project.id)).resolves.toMatchObject({
        status: taskStatus, ownerNode: peer.id, ownerName: peer.name, agentId: remoteAgent.id, agentName: remoteAgent.name,
      })
      expect(call).toHaveBeenCalledWith(peer.id, 'projects.folderReady', expect.any(Array), expect.anything())
    } finally { await ctx.fiber.dispose() }
  })

  it('asks for the computer of an agent it cannot find', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
      vi.spyOn(ctx.nodes, 'call').mockResolvedValue(undefined)
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', ownerNode: peer.id, agentId: 'codex-3' })
      const api = createApi(ctx, { ...desktop, local: false, scope: 'coordinate' }).handlers
      const message = "That agent is not on this computer or on the task's computer. Name its computer."

      expect(() => ctx.projects.updateTask(task.id, { agentId: 'unknown' })).toThrow(message)
      await expect(api['tasks.update']!(task.code, { agentId: 'unknown' }, project.id)).rejects.toThrow(message)
      expect(ctx.projects.task(task.id)).toEqual(task)
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps the local computer when changing to another local agent', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
      ctx.projects.setFolder(project.id, dataDir)
      const first = ctx.bots.create({ ...agent, name: 'First' })
      const next = ctx.bots.create({ ...agent, name: 'Next' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', agentId: first.id })
      const api = createApi(ctx, { ...desktop, local: false, scope: 'coordinate' }).handlers

      await expect(api['tasks.update']!(task.code, { agentId: next.id }, project.id)).resolves.toMatchObject({
        ownerNode: ctx.nodes.self().id, agentId: next.id, agentName: next.name,
      })
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps a started task on its computer when given a local agent', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
      vi.spyOn(ctx.nodes, 'list').mockReturnValue([peer])
      const local = ctx.bots.create({ ...agent, name: 'Local builder' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', status: 'In progress', ownerNode: peer.id, agentId: 'codex-3' })

      expect(() => ctx.projects.updateTask(task.id, { agentId: local.id })).toThrow('already started and cannot be moved')
      expect(ctx.projects.task(task.id)).toEqual(task)
    } finally { await ctx.fiber.dispose() }
  })
})

it('names the computer on merge waits saved by older versions', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Change', status: 'Review' })
    const scope = `project:${project.id}`
    const self = ctx.nodes.self()
    const notice = 'Waiting for the project merge turn for 5s'
    const reason = notice + ' (holder unknown).'
    ctx.oplog.write(scope, 'project', project.id, { merger: { nodeId: self.id, agentId: 'merge', name: 'Merger agent' } })
    ctx.oplog.write(scope, 'task', task.id, { ownerNode: 'peer', ownerName: 'Workshop', reviewNotice: reason })
    ctx.oplog.write(scope, 'merge-request', task.id, { id: 'request', head: 'head', pr: 'pr', summary: '', state: 'merging', reason })
    const expected = { reviewNotice: notice + ' (held by Workshop).', mergeRequest: { reason: notice + ` (held by ${self.name}).` } }
    expect(ctx.projects.task(task.id)).toMatchObject(expected)
    expect(ctx.projects.board(project.id)).toMatchObject([expected])
  } finally { await ctx.fiber.dispose() }
})

it('changes the merging computer only while the silent one still holds the role', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const self = ctx.nodes.self()
    const former = { nodeId: 'laptop', agentId: 'merge', name: 'Merge on Laptop' }
    ctx.projects.setMerger(project.id, former)
    const winner = { nodeId: self.id, agentId: 'local', name: `Local on ${self.name}` }
    ctx.projects.takeOverMerger(project.id, { nodeId: 'mini', name: 'Mac mini' }, winner)
    expect(ctx.projects.merger(project.id)).toEqual(former)
    expect(ctx.projects.mergerTakeover(project.id)).toBeUndefined()

    ctx.projects.takeOverMerger(project.id, { nodeId: 'laptop', name: 'Laptop' }, winner)
    expect(ctx.projects.merger(project.id)).toEqual(winner)
    expect(ctx.projects.project(project.id)?.merger).toEqual(winner)
    const takeover = ctx.projects.mergerTakeover(project.id)
    expect(takeover).toEqual({ id: expect.any(String), formerNodeId: 'laptop', formerName: 'Laptop' })

    // The former merging computer reaching this call later does not take the role back.
    ctx.projects.takeOverMerger(project.id, { nodeId: 'laptop', name: 'Laptop' }, former)
    expect(ctx.projects.merger(project.id)).toEqual(winner)
    expect(ctx.projects.mergerTakeover(project.id)).toEqual(takeover)
  } finally { await ctx.fiber.dispose() }
})

it('clears only waiting reviewer notices in Review when the person takes over', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const other = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Other' })
    const waiting = [
      'No reachable reviewer other than the author. Try again later.',
      'Available reviewers cannot guarantee a review without commands or writes.',
    ]
    const notices = [...waiting, 'Review failed.', 'A check failed.', 'Reviewer: please add a test.']
    const tasks = notices.map(reviewNotice => {
      const task = ctx.projects.createTask({ projectId: project.id, name: reviewNotice, status: 'Review' })
      return ctx.projects.record(task.id, { reviewNotice })
    })
    const elsewhere = ctx.projects.createTask({ projectId: other.id, name: 'Other task', status: 'Review' })
    ctx.projects.record(elsewhere.id, { reviewNotice: waiting[0]! })
    const backlog = ctx.projects.createTask({ projectId: project.id, name: 'Backlog task' })
    ctx.projects.record(backlog.id, { reviewNotice: waiting[0]! })
    // Project settings apply to tasks owned by linked computers too.
    ctx.oplog.write(`project:${project.id}`, 'task', tasks[0]!.id, { ownerNode: 'peer', ownerName: 'Other computer' })

    expect(ctx.projects.setReview(project.id, 'person').review).toBe('person')
    expect(tasks.map(task => ctx.projects.task(task.id)?.reviewNotice)).toEqual([
      undefined, undefined, ...notices.slice(2),
    ])
    expect(tasks.every(task => ctx.projects.task(task.id)?.status === 'Review')).toBe(true)
    expect(ctx.projects.task(elsewhere.id)?.reviewNotice).toBe(waiting[0])
    expect(ctx.projects.task(backlog.id)?.reviewNotice).toBe(waiting[0])

    ctx.projects.setReview(project.id, 'reviewer')
    expect(tasks.map(task => ctx.projects.task(task.id)?.reviewNotice)).toEqual([
      undefined, undefined, ...notices.slice(2),
    ])
  } finally { await ctx.fiber.dispose() }
})

describe('businesses, projects and boards', () => {
  it('creates a missing shared business and retains it across restart', async () => {
    const ctx = await core()
    const project = ctx.projects.adopt({ id: 'shared-runtime', name: 'Runtime', business: 'PerkOS' })
    expect(ctx.orgs.list().find(org => org.id === project.orgId)?.name).toBe('PerkOS')
    expect(project.sharedBusiness).toBe('PerkOS')
    ctx.projects.adopt({ id: 'shared-second', name: 'Second', business: 'PerkOS' })
    expect(ctx.orgs.list().filter(org => org.name === 'PerkOS')).toHaveLength(1)
    await ctx.fiber.dispose()
    const again = await core()
    try {
      expect(again.projects.project(project.id)).toMatchObject({ orgId: project.orgId, sharedBusiness: 'PerkOS' })
    } finally { await again.fiber.dispose() }
  })

  it('publishes the business of a project saved before shared business names', async () => {
    const ctx = await core()
    const org = ctx.orgs.create('PerkOS')
    await ctx.fiber.dispose()
    writeFileSync(join(dataDir, 'projects.json'), JSON.stringify([{ id: 'legacy-business', orgId: org.id, name: 'Runtime', goal: '', createdAt: 1, updatedAt: 1 }]))
    const again = await core()
    try {
      expect(again.projects.project('legacy-business')?.sharedBusiness).toBe('PerkOS')
      expect(again.oplog.get('project:legacy-business', 'project', 'legacy-business')?.['business']).toBe('PerkOS')
    } finally { await again.fiber.dispose() }
  })

  it('starts with one business, keeps agents in the business that is open, and Sparky in all of them', async () => {
    const ctx = await core()
    const [first] = ctx.orgs.list()
    expect(first).toMatchObject({ name: 'My business', isDefault: true })
    const [sparky] = ctx.bots.list()
    expect(sparky?.orgId).toBeUndefined()

    const scout = ctx.bots.create({ ...agent, name: 'Scout' })
    expect(scout.orgId).toBe(first?.id)
    const cafe = ctx.orgs.create('Two-Table Cafe')
    expect(ctx.orgs.active()).toBe(cafe.id)
    expect(ctx.bots.create({ ...agent, name: 'Barista' }).orgId).toBe(cafe.id)
    expect(() => ctx.orgs.create('  ')).toThrow('A business needs a name.')
    await ctx.fiber.dispose()

    const again = await core()
    expect(again.orgs.active()).toBe(cafe.id)
    expect(again.orgs.list().map(org => org.name)).toEqual(['My business', 'Two-Table Cafe'])
    await again.fiber.dispose()
  })

  it('keeps tasks on their project\'s board, for the business\'s agents or Sparky only', async () => {
    const ctx = await core()
    const home = ctx.orgs.active()
    const scout = ctx.bots.create({ ...agent, name: 'Scout' })
    const [sparky] = ctx.bots.list()
    const cafe = ctx.orgs.create('Two-Table Cafe')
    const barista = ctx.bots.create({ ...agent, name: 'Barista' })
    const launch = ctx.projects.create({ orgId: home, name: 'Launch day', goal: 'Open the doors on Friday.' })

    const changed = vi.fn()
    ctx.on('board/changed', changed)
    const menu = ctx.projects.createTask({ projectId: launch.id, name: 'Write the menu', agentId: scout.id, priority: 'High' })
    expect(menu).toMatchObject({ status: 'Backlog', priority: 'High', agentId: scout.id })
    expect(ctx.projects.createTask({ projectId: launch.id, name: 'Plan the week', agentId: sparky?.id }).agentId).toBe(sparky?.id)
    expect(() => ctx.projects.createTask({ projectId: launch.id, name: 'Pull shots', agentId: barista.id })).toThrow('Barista works for another business.')

    const moved = ctx.projects.updateTask(menu.id, { status: 'In progress', agentId: '' })
    expect(moved.status).toBe('In progress')
    expect(moved.agentId).toBeUndefined()
    expect(changed).toHaveBeenLastCalledWith({ projectId: launch.id, revision: expect.any(Number),
      changes: [{ topic: 'tasks', id: menu.id, fields: expect.arrayContaining(['status', 'agentId']) }] })
    expect(ctx.projects.board(launch.id).map(task => task.name)).toEqual(['Write the menu', 'Plan the week'])

    const other = ctx.projects.create({ orgId: cafe.id, name: 'Menu board' })
    expect(ctx.projects.board(other.id)).toEqual([])
    ctx.projects.remove(launch.id)
    expect(ctx.projects.board(launch.id)).toEqual([])
    expect(existsSync(join(dataDir, 'tasks.json'))).toBe(false)
    await ctx.fiber.dispose()
  })

  it('moves agents saved before businesses into the first business, leaving Sparky in all of them', async () => {
    writeFileSync(join(dataDir, 'bots.json'), JSON.stringify([
      { id: 'a', name: 'Sparky', role: 'assistant', avatar: 'sparky', runtime: 'free', model: '', instructions: '', createdAt: 1 },
      { id: 'b', name: 'Scout', role: 'researcher', avatar: 2, runtime: 'free', model: '', instructions: '', createdAt: 2 },
    ]))
    const ctx = await core()
    const [sparky, scout] = ctx.bots.list()
    expect(sparky?.orgId).toBeUndefined()
    expect(scout?.orgId).toBe(ctx.orgs.defaultOrg().id)
    expect(JSON.parse(readFileSync(join(dataDir, 'bots.json'), 'utf8'))[1].orgId).toBe(ctx.orgs.defaultOrg().id)
    await ctx.fiber.dispose()
  })
})

it('seeds merge limits and keeps edited policy in shared project settings', async () => {
  const ctx = await core()
  try {
    const plain = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Plain', goal: '' })
    const runtime = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'PerkOS Runtime', goal: '' })
    expect(plain).toMatchObject({ mergeAfterApproval: false, mergeSensitivePaths: ['.github/**', 'perkos.json', 'package.json', '**/*lock*', '**/go.sum'], mergeMaxLines: 600, mergeMaxDiff: 60_000, checkMinutes: 10 })
    expect(runtime.mergeSensitivePaths).toEqual(['.github/**', 'perkos.json', 'package.json', '**/*lock*', '**/go.sum', 'src/main/core/git.ts', 'src/main/core/ship.ts', 'src/main/core/agent-env.ts', 'src/main/core/secrets.ts', 'src/main/plugins/runtime-subscriptions/vendors.ts', 'src/main/plugins/runtime-subscriptions/github.ts'])
    let changed = 0
    ctx.on('projects/changed', () => { changed++ })
    ctx.projects.setMergePolicy(plain.id, ['private/**'], 120, 90_000)
    expect(ctx.projects.project(plain.id)).toMatchObject({ mergeSensitivePaths: ['private/**'], mergeMaxLines: 120, mergeMaxDiff: 90_000 })
    ctx.projects.setMergePolicy(plain.id, ['private/**'], 120, undefined, 25)
    ctx.projects.setMergePolicy(plain.id, ['private/**'], 120)
    expect(ctx.projects.project(plain.id)).toMatchObject({ mergeMaxDiff: 90_000, checkMinutes: 25 })
    for (const invalid of [4, 61, 10.5]) {
      expect(() => ctx.projects.setMergePolicy(plain.id, [], 120, undefined, invalid)).toThrow('Check time must be a whole number from 5 to 60 minutes.')
    }
    ctx.projects.setMergeAfterApproval(plain.id, true)
    expect(ctx.projects.project(plain.id)?.mergeAfterApproval).toBe(true)
    expect(ctx.oplog.get(`project:${plain.id}`, 'project', plain.id)?.mergeAfterApproval).toBe(true)
    ctx.projects.setMergeAfterApproval(plain.id, false)
    expect(ctx.projects.project(plain.id)?.mergeAfterApproval).toBe(false)
    expect(ctx.oplog.get(`project:${plain.id}`, 'project', plain.id)).toMatchObject({ mergeSensitivePaths: ['private/**'], mergeMaxLines: 120, mergeMaxDiff: 90_000, checkMinutes: 25 })
    for (const invalid of [999, 200_001, 1_000.5]) {
      expect(() => ctx.projects.setMergePolicy(plain.id, [], 120, invalid)).toThrow('Diff size must be a whole number')
    }
    ctx.oplog.write(`project:${plain.id}`, 'project', plain.id, { mergeMaxDiff: 500_000 })
    expect(ctx.projects.project(plain.id)?.mergeMaxDiff).toBe(200_000)
    for (const invalid of [null, '80000', 999, 500_000.5, 1_000.5]) {
      ctx.oplog.write(`project:${plain.id}`, 'project', plain.id, { mergeMaxDiff: invalid })
      expect(ctx.projects.project(plain.id)?.mergeMaxDiff).toBe(60_000)
    }
    expect(changed).toBeGreaterThan(0)
    for (const invalid of [-1, 1.5, 'x', 1e12]) {
      ctx.oplog.write(`project:${plain.id}`, 'project', plain.id, { mergeMaxLines: invalid })
      expect(ctx.projects.project(plain.id)?.mergeMaxLines).toBe(600)
    }
    for (const invalid of [-1, 5_001]) {
      expect(() => ctx.projects.setMergePolicy(plain.id, [], invalid)).toThrow('Changed lines must be a whole number from 0 to 5,000.')
    }
    for (const valid of [0, 5_000]) {
      expect(ctx.projects.setMergePolicy(plain.id, [], valid).mergeMaxLines).toBe(valid)
    }
  } finally { await ctx.fiber.dispose() }
})

describe('task codes', () => {
  it('reads tasks without listing the task scope or writing', async () => {
    const ctx = await core()
    try {
      const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
      const task = ctx.projects.createTask({ projectId: project.id, name: 'First' })
      const list = vi.spyOn(ctx.oplog, 'list')
      const write = vi.spyOn(ctx.oplog, 'write')
      expect(ctx.projects.task(task.id)?.code).toBe('TASK-1')
      expect(list).not.toHaveBeenCalledWith(`project:${project.id}`, 'task')
      ctx.projects.board(project.id)
      expect(write).not.toHaveBeenCalled()
    } finally { await ctx.fiber.dispose() }
  })

  it('assigns codes on create and uses the editable shared project key', async () => {
    const ctx = await core()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'PerkOS Runtime' })
    const write = vi.spyOn(ctx.oplog, 'write')
    const first = ctx.projects.createTask({ projectId: project.id, name: 'First' })
    expect(first.code).toBe('TASK-1')
    expect(write.mock.calls.find(call => call[1] === 'task' && call[2] === first.id)?.[3]).toMatchObject({ code: 'TASK-1', allocation: 'TASK-1' })
    ctx.projects.update(project.id, { key: 'PRT' })
    expect(ctx.projects.task(first.id)?.code).toBe('PRT-1')
    expect(ctx.oplog.get(`project:${project.id}`, 'task', first.id)?.allocation).toBe('TASK-1')
    expect(ctx.projects.createTask({ projectId: project.id, name: 'Second' }).code).toBe('PRT-2')
    expect(() => ctx.projects.update(project.id, { key: ' pr ' })).toThrow('PR looks like a pull request. Pick another key.')
    for (const key of ['', 'ABCDE', 'A1']) expect(() => ctx.projects.update(project.id, { key })).toThrow('Use one to four letters')
    await ctx.fiber.dispose()
  })

  it('migrates automatic initials once and preserves chosen prefixes', async () => {
    const ctx = await core()
    const scope = 'project:legacy-prefix'
    ctx.oplog.write(scope, 'project', 'legacy-prefix', { key: 'PR' })
    ctx.oplog.write(scope, 'task', 'old', { name: 'Old', createdAt: 1, allocation: 'PR-36', code: 'PR-36' })
    ctx.projects.adopt({ id: 'legacy-prefix', name: 'PerkOS Runtime' })
    expect(ctx.projects.task('old')?.code).toBe('TASK-36')
    expect(ctx.oplog.get(scope, 'project', 'legacy-prefix')).toMatchObject({ key: 'TASK', taskCodePrefixMigrated: true })
    expect(ctx.projects.createTask({ projectId: 'legacy-prefix', name: 'Next' }).code).toBe('TASK-37')

    const chosenScope = 'project:chosen'
    ctx.oplog.write(chosenScope, 'project', 'chosen', { key: 'TEAM' })
    ctx.oplog.write(chosenScope, 'task', 'chosen-task', { name: 'Chosen', createdAt: 1, allocation: 'TEAM-9', code: 'TEAM-9' })
    ctx.projects.adopt({ id: 'chosen', name: 'PerkOS Runtime' })
    expect(ctx.projects.project('chosen')?.key).toBe('TEAM')
    ctx.projects.update('chosen', { name: 'Team' })
    await ctx.fiber.dispose()
    const again = await core()
    expect(again.projects.project('chosen')?.key).toBe('TEAM')
    expect(again.projects.task('chosen-task')?.code).toBe('TEAM-9')
    expect(again.projects.task('old')?.code).toBe('TASK-36')
    await again.fiber.dispose()
  })

  it('backfills once in creation order', async () => {
    writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify([
      { id: 'z', projectId: 'legacy', name: 'Later', createdAt: 2 },
      { id: 'a', projectId: 'legacy', name: 'Earlier', createdAt: 1 },
    ]))
    const ctx = await core()
    const project = ctx.projects.adopt({ id: 'legacy', name: 'Runtime' })
    const scope = `project:${project.id}`
    expect(ctx.projects.board(project.id).map(task => task.code)).toEqual(['TASK-1', 'TASK-2'])
    const count = ctx.oplog.since(scope, {}).length
    ctx.projects.board(project.id)
    expect(ctx.oplog.since(scope, {}).length).toBe(count)
    await ctx.fiber.dispose()
  })

  it('backfills an existing project at startup before any task read', async () => {
    writeFileSync(join(dataDir, 'projects.json'), JSON.stringify([
      { id: 'legacy', orgId: 'old', name: 'Runtime', goal: '', createdAt: 1, updatedAt: 1 },
    ]))
    writeFileSync(join(dataDir, 'tasks.json'), JSON.stringify([
      { id: 'old-task', projectId: 'legacy', name: 'Earlier', createdAt: 1 },
    ]))
    const ctx = await core()
    expect(ctx.oplog.get('project:legacy', 'task', 'old-task')?.code).toBe('TASK-1')
    const count = ctx.oplog.since('project:legacy', {}).length
    await ctx.fiber.dispose()
    const again = await core()
    expect(again.oplog.since('project:legacy', {}).length).toBe(count)
    await again.fiber.dispose()
  })

  it('never reuses a removed task number', async () => {
    const ctx = await core()
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const first = ctx.projects.createTask({ projectId: project.id, name: 'First' })
    ctx.projects.removeTask(first.id)
    expect(ctx.projects.createTask({ projectId: project.id, name: 'Next' }).code).toBe('TASK-2')
    await ctx.fiber.dispose()
  })

  it('repairs two offline creates identically on both computers and keeps the repair', async () => {
    const left = await core()
    const project = left.projects.create({ orgId: left.orgs.active(), name: 'Runtime' })
    const otherDir = mkdtempSync(join(tmpdir(), 'perkos-codes-peer-'))
    const right = new Context()
    try {
      await right.plugin(Orgs, { dataDir: otherDir })
      await right.plugin(Bots, { dataDir: otherDir })
      await sharedData(right, otherDir)
      await right.plugin(Projects, { dataDir: otherDir })
      right.projects.adopt(project)
      const a = left.projects.createTask({ projectId: project.id, name: 'Left' })
      const b = right.projects.createTask({ projectId: project.id, name: 'Right' })
      expect(a.code).toBe(b.code)
      const scope = `project:${project.id}`
      const l = left.oplog.since(scope, {})
      const r = right.oplog.since(scope, {})
      left.oplog.apply(scope, r)
      right.oplog.apply(scope, l)
      const expected = [a, b].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      expect(left.projects.board(project.id).map(task => [task.id, task.code])).toEqual(expected.map((task, i) => [task.id, `TASK-${i + 1}`]))
      expect(right.projects.board(project.id)).toMatchObject(left.projects.board(project.id).map(({ id, code }) => ({ id, code })))
      left.oplog.apply(scope, right.oplog.since(scope, {}))
      right.oplog.apply(scope, left.oplog.since(scope, {}))
      left.projects.update(project.id, { key: 'TEAM' })
      right.oplog.apply(scope, left.oplog.since(scope, {}))
      left.oplog.apply(scope, right.oplog.since(scope, {}))
      expect(right.projects.board(project.id).map(task => task.code)).toEqual(['TEAM-1', 'TEAM-2'])
      expect(left.projects.board(project.id).map(task => task.code)).toEqual(['TEAM-1', 'TEAM-2'])
      left.projects.createTask({ projectId: project.id, name: 'Third' })
      expect(left.projects.task(expected[1]!.id)?.code).toBe('TEAM-2')
      expect(right.projects.board(project.id).map(task => task.code)).toEqual(['TEAM-1', 'TEAM-2'])
    } finally {
      await left.fiber.dispose()
      await right.fiber.dispose()
      rmSync(otherDir, { recursive: true, force: true })
    }
  })
})

it('waiting label lists each code with its status', () => {
  expect(waitingLabel([{ name: 'First', code: 'PRT-31', status: 'Review' }, { name: 'Second', code: 'PRT-4', status: 'In progress' }])).toBe('Waiting: PRT-31 (Review), PRT-4 (In progress)')
})

it('sets, replaces and clears waits for another project', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Console' })
    const api = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'API' })
    const endpoint = ctx.projects.createTask({ projectId: api.id, name: 'Endpoint', status: 'Review' })
    const ready = ctx.projects.createTask({ projectId: api.id, name: 'Ready', status: 'Done' })
    const task = ctx.projects.createTask({
      projectId: project.id, name: 'Connect', outsideWaits: [{ projectId: api.id, task: endpoint.code! }],
    })
    expect(task.outsideWaits).toEqual([{ projectId: api.id, taskId: endpoint.id, label: 'API TASK-1', status: 'Review' }])
    expect(waitingLabel(waitingFor(ctx.projects.board(project.id)).get(task.id)!)).toBe('Waiting: API TASK-1 (Review)')
    const replaced = ctx.projects.updateTask(task.id, { outsideWaits: [{ projectId: api.id, task: ready.id }] })
    expect(replaced.outsideWaits).toEqual([{ projectId: api.id, taskId: ready.id, label: 'API TASK-2', status: 'Done' }])
    expect(waitingFor(ctx.projects.board(project.id)).get(task.id)).toEqual([])
    expect(ctx.projects.updateTask(task.id, { name: 'Connect API' }).outsideWaits).toEqual(replaced.outsideWaits)
    expect(ctx.projects.updateTask(task.id, { outsideWaits: [] }).outsideWaits).toBeUndefined()
    expect(ctx.oplog.get(`project:${project.id}`, 'task', task.id)?.outsideWaits).toEqual([])
  } finally { await ctx.fiber.dispose() }
})

it('refuses invalid outside waits and cycles through local and outside waits', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Console' })
    const api = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'API' })
    const draft = { projectId: project.id, name: 'Connect' }
    const task = ctx.projects.createTask(draft)
    const endpoint = ctx.projects.createTask({
      projectId: api.id, name: 'Endpoint', outsideWaits: [{ projectId: project.id, task: task.id }],
    })
    const wrapper = ctx.projects.createTask({ projectId: api.id, name: 'Wrapper', parents: [endpoint.id] })
    const wait = { projectId: api.id, task: wrapper.id }
    const cases = [
      [[{ projectId: 'missing', task: endpoint.id }], 'This computer does not have the project of that wait.'],
      [[{ projectId: api.id, task: task.id }], `Task ${task.id} was not found in this project.`],
      [[{ projectId: project.id, task: task.id }], 'Use a normal wait for a task of the same project.'],
      [Array.from({ length: 21 }, () => wait), 'A task can have at most 20 waits for other projects.'],
      [[wait], 'Those waits would create a cycle.'],
    ] as const
    for (const [waits, message] of cases) {
      const outsideWaits = [...waits]
      expect(() => ctx.projects.updateTask(task.id, { outsideWaits })).toThrow(message)
      if (message !== 'Those waits would create a cycle.') {
        expect(() => ctx.projects.createTask({ ...draft, outsideWaits })).toThrow(message)
      }
    }
    expect(ctx.projects.task(task.id)?.outsideWaits).toBeUndefined()
  } finally { await ctx.fiber.dispose() }
})

it('bounds stored acceptance when creating or updating a task', async () => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const acceptance = 'A'.repeat(4000)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'First', acceptance: acceptance + 'B' })
    expect(task.acceptance).toBe(acceptance)
    const edited = 'C'.repeat(4000)
    expect(ctx.projects.updateTask(task.id, { acceptance: ' ' + edited + 'D' }).acceptance).toBe(edited)
  } finally { await ctx.fiber.dispose() }
})

it('includes codes in Sparky planning and project chat context', async () => {
  const ctx = await core()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
  const task = ctx.projects.createTask({ projectId: project.id, name: 'First' })
  expect(planPrompt({ project, business: 'Test', board: [task], computers: [] })).toContain('TASK-1 First')
  expect(projectBrief({ project, business: 'Test', tasks: [task], team: ctx.bots.list(), sparky: ctx.bots.list()[0]! })).toContain('TASK-1 First')
  await ctx.fiber.dispose()
})

it('waiting label falls back to the task name without a code', () => {
  expect(waitingLabel([{ name: 'Legacy task', status: 'Review' }])).toBe('Waiting: Legacy task (Review)')
})

it('backfills Cycle 1 once, assigns new tasks and rolls unfinished work forward', async () => {
  const ctx = await core()
  const p = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cycles' })
  const scope = `project:${p.id}`
  ctx.oplog.write(scope, 'task', 'legacy', { name: 'Old work', status: 'Done', createdAt: 1 })
  const first = `${p.id}:cycle:1`
  expect(ctx.projects.task('legacy')?.cycleId).toBe(first)
  const before = ctx.oplog.since(scope, {}).length
  ctx.projects.board(p.id)
  ctx.projects.list()
  expect(ctx.oplog.since(scope, {})).toHaveLength(before)
  const pending = ['Backlog', 'In progress', 'Review'].map(status => ctx.projects.createTask({ projectId: p.id, name: status, status: status as Task['status'] }))
  expect(pending.every(t => t.cycleId === first)).toBe(true)
  ctx.projects.closeCycle(p.id, first)
  const project = ctx.projects.project(p.id)!
  expect(project.currentCycleId).toBe(`${p.id}:cycle:2`)
  expect(ctx.projects.task('legacy')?.cycleId).toBe(first)
  expect(pending.every(t => ctx.projects.task(t.id)?.cycleId === project.currentCycleId)).toBe(true)
  expect(ctx.projects.createTask({ projectId: p.id, name: 'New cycle' }).cycleId).toBe(project.currentCycleId)
  ctx.projects.closeCycle(p.id, first)
  expect(ctx.projects.project(p.id)?.cycles).toHaveLength(2)
  await ctx.fiber.dispose()
})

it('records statusAt only when a task enters a different column', async () => {
  const ctx = await core()
  const now = vi.spyOn(Date, 'now').mockReturnValue(100)
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Task' })
    expect(task.statusAt).toBe(100)
    now.mockReturnValue(200)
    expect(ctx.projects.updateTask(task.id, { status: 'In progress' }).statusAt).toBe(200)
    now.mockReturnValue(300)
    expect(ctx.projects.updateTask(task.id, { status: 'In progress', name: 'Renamed' }).statusAt).toBe(200)
    expect(ctx.projects.record(task.id, { status: 'Review' }).statusAt).toBe(300)
    now.mockReturnValue(400)
    expect(ctx.projects.record(task.id, { result: 'Ready' }).statusAt).toBe(300)
    expect(ctx.projects.decide(task.id, { status: 'Done' }).statusAt).toBe(400)
  } finally {
    now.mockRestore()
    await ctx.fiber.dispose()
  }
})

it.each([
  [undefined, undefined, undefined],
  ['Review', undefined, undefined],
  [undefined, 'awaiting_merge', 'Person decided.'],
  ['Backlog', undefined, 'Person decided.'],
  ['Done', undefined, 'Person decided.'],
] as const)('decides a Review task with status %s and dispatch %s', async (status, dispatchState, notice) => {
  const ctx = await core()
  try {
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Task', status: 'Review' })
    const reviewRetry = { source: 'old', attempts: 3, version: 'old', reviewer: 'reader' }
    ctx.projects.record(task.id, { dispatchState, reviewNotice: 'Person decided.', reviewRetry, reviewAttempt: 'old' })
    const decided = ctx.projects.decide(task.id, { status })
    expect(decided.reviewNotice).toBe(notice)
    expect(decided.reviewRetry).toEqual(notice === undefined ? undefined : reviewRetry)
    expect(decided.reviewAttempt).toBeUndefined()
    expect(decided.status).toBe(status ?? 'Review')
  } finally { await ctx.fiber.dispose() }
})

it('keeps the whole shared allowed list in effect after the update, and asks only about later changes', async () => {
  const ctx = await core()
  const studio = await core(mkdirSync(join(dataDir, 'studio'), { recursive: true })!)
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
  const scope = 'project:' + project.id
  const author = studio.nodes.self().id
  // Store the first list using the old apply path, as it was before this computer kept decisions.
  const first = {
    id: 'allow-studio-1', scope, node: author, seq: 1, lamport: 101, entity: 'project',
    entityId: project.id, field: 'allow', value: ['npm test', 'npm run lint'], base: null, at: new Date().toISOString(),
  }
  for (const computer of [ctx, studio]) {
    const oldLog = new BeforeApply(computer.db.database, 'old-receiver', computer.db.transaction)
    expect(oldLog.apply(scope, [first])).toMatchObject({ applied: 1 })
  }
  const later = studio.oplog.write(scope, 'project', project.id, { allow: ['npm test', 'npm run lint', 'npm run e2e'] }, 'window')
  await studio.fiber.dispose()
  await ctx.fiber.dispose()
  rmSync(join(dataDir, 'allowed-commands.json'), { force: true })

  const updated = await core()
  try {
    expect(updated.projects.project(project.id)?.allow).toEqual(['npm test', 'npm run lint'])
    expect(updated.projects.pendingAllowed(project.id)).toEqual([])
    expect(existsSync(join(dataDir, 'allowed-commands.json'))).toBe(true)
    expect(updated.oplog.apply(scope, later, author)).toMatchObject({ applied: 0, waiting: 1 })
    expect(updated.projects.project(project.id)?.allow).toEqual(['npm test', 'npm run lint'])
    expect(updated.oplog.heldReach(new Set())).toMatchObject({ field: 'allow', change: { commands: ['npm run e2e'] } })
  } finally { await updated.fiber.dispose() }

  // Decisions kept from then on: a restart does not approve what waits.
  const restarted = await core()
  try {
    expect(restarted.projects.project(project.id)?.allow).toEqual(['npm test', 'npm run lint'])
    const held = restarted.oplog.heldReach(new Set())
    expect(held).toMatchObject({ field: 'allow', change: { commands: ['npm run e2e'] } })
    restarted.oplog.answerReach(held!.id, true)
    restarted.oplog.approveReachCommands(scope, commands => restarted.projects.decideAllowed(project.id, commands, true))
    expect(restarted.projects.project(project.id)?.allow).toEqual(['npm test', 'npm run lint', 'npm run e2e'])
  } finally { await restarted.fiber.dispose() }
})
