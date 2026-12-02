import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import * as git from '../src/main/core/git'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { buildApi } from '../src/shared/client'
import { readyToRoute } from '../src/shared/routing'
import { waitingFor, waitingLabel } from '../src/shared/tasks'
import { sharedData, testCheckout } from './shared-data'

const task = { id: 'console', name: 'Update the console', status: 'Backlog' } as const
const wait = { projectId: 'api', taskId: 'route', label: 'PerkOS API TASK-3', status: 'In progress' } as const

it('blocks on unfinished outside tasks and displays their labels once', () => {
  const blockers = waitingFor([{ ...task, outsideWaits: [wait] }]).get(task.id)!
  expect(blockers).toEqual([{
    id: 'outside:api:route', name: wait.label, code: wait.label, status: 'In progress',
  }])
  expect(waitingLabel(blockers)).toBe('Waiting: PerkOS API TASK-3 (In progress)')
})

it('releases a task when all its outside waits are Done', () => {
  expect(waitingFor([{ ...task, outsideWaits: [{ ...wait, status: 'Done' }] }]).get(task.id)).toEqual([])
})

it('lists local blockers alongside outside waits whose status is unknown', () => {
  const parent = { id: 'parent', name: 'Local parent', code: 'TASK-1', status: 'Review' } as const
  const blockers = waitingFor([
    parent,
    { ...task, parents: [parent.id], outsideWaits: [{ ...wait, status: 'unknown' }] },
  ]).get(task.id)!
  expect(waitingLabel(blockers)).toBe('Waiting: TASK-1 (Review), PerkOS API TASK-3 (Backlog)')
})

it('keeps a parent edge blocked even if the parent row and its deletion marker are missing', () => {
  expect(waitingFor([{ ...task, parents: ['unknown-parent'] }]).get(task.id)).toEqual([
    { id: 'unknown-parent', name: 'Unavailable prerequisite', status: 'Backlog', deleted: true },
  ])
})

it('looks up finished parents while counting waits only for queued cards', () => {
  const parent = { id: 'parent', name: 'Finished prerequisite', status: 'Done' } as const
  const waiting = { ...task, parents: [parent.id, 'missing'] }
  const waits = waitingFor([parent, waiting], [waiting])
  expect(waits.has(parent.id)).toBe(false)
  expect(waits.get(task.id)).toEqual([
    { id: 'missing', name: 'Unavailable prerequisite', status: 'Backlog', deleted: true },
  ])
})

async function taskBoard() {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-task-done-'))
  const ctx = new Context()
  const dispose = async () => {
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  }
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Work, { dataDir })
    const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Runtime' })
    const { handlers } = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {} })
    const api = buildApi(async <T>(method: string, ...args: unknown[]) => await handlers[method]!(...args) as T, () => () => {})
    const parent = ctx.projects.createTask({ projectId: project.id, name: 'First', status: 'Review' })
    const child = ctx.projects.createTask({ projectId: project.id, name: 'Second', parents: [parent.id] })
    const blockers = () => waitingFor(ctx.projects.board(project.id)).get(child.id)
    return { ctx, api, project, parent, child, blockers, dataDir, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

it.each(['MERGED', 'OPEN', 'CLOSED', undefined] as const)('uses GitHub merge evidence when a task is marked Done (%s)', async state => {
  const { ctx, api, project, parent, child, blockers, dispose } = await taskBoard()
  const pr = 'https://github.com/example/runtime/pull/7'
  const lookup = vi.spyOn(git, 'gitHubPullRequestState').mockResolvedValue(state)
  try {
    ctx.projects.record(parent.id, { pr, dispatchState: 'awaiting_merge' })
    const status = state === 'MERGED' ? 'Done' : 'Review'
    const completion = state === 'MERGED' ? { kind: 'pull-request', pr } : { kind: 'closed-without-merge' }
    const saved = await api.tasks.update(parent.id, { status: 'Done' })
    expect(saved).toMatchObject({ status, completion })
    expect(ctx.oplog.get(`project:${project.id}`, 'task', parent.id)?.status).toBe(status)
    expect(saved.dispatchState).toBeUndefined()
    expect(lookup).toHaveBeenCalledExactlyOnceWith(pr)
    expect(ctx.projects.task(parent.id)?.completion).toEqual(completion)
    expect(blockers()).toHaveLength(state === 'MERGED' ? 0 : 1)
    expect(readyToRoute(ctx.projects.board(project.id)).map(task => task.id)).toEqual(state === 'MERGED' ? [child.id] : [])
    if (state !== 'MERGED') {
      expect(saved.reviewNotice).toBe('Closed without merge')
      expect(waitingLabel(blockers()!)).toContain('Closed without merge')
    }
  } finally {
    lookup.mockRestore()
    await dispose()
  }
})

it('does not apply evidence if the task’s pull request changes while the lookup runs', async () => {
  const { ctx, api, parent, blockers, dispose } = await taskBoard()
  const pr = 'https://github.com/example/runtime/pull/7'
  let merged!: (state: 'MERGED') => void
  const lookup = vi.spyOn(git, 'gitHubPullRequestState').mockReturnValue(new Promise(resolve => { merged = resolve }))
  try {
    ctx.projects.record(parent.id, { pr })
    const saving = api.tasks.update(parent.id, { status: 'Done' })
    ctx.projects.record(parent.id, { pr: 'https://github.com/example/runtime/pull/8' })
    merged('MERGED')
    await expect(saving).rejects.toThrow('task changed')
    expect(ctx.projects.task(parent.id)?.status).toBe('Review')
    expect(blockers()).toHaveLength(1)
  } finally {
    lookup.mockRestore()
    await dispose()
  }
})

it('accepts the branch tip in origin main and keeps the verified commit on the task', async () => {
  const { ctx, api, project, parent, blockers, dataDir, dispose } = await taskBoard()
  try {
    const origin = join(dataDir, 'origin.git')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    const folder = testCheckout(dataDir, join(dataDir, 'checkout'), origin)
    const run = (...args: string[]) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
    run('push', '-q', 'origin', 'main')
    run('switch', '-q', '-c', 'task-branch')
    run('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'Task commit')
    const head = run('rev-parse', 'HEAD')
    ctx.projects.setFolder(project.id, folder)
    ctx.projects.record(parent.id, { branch: 'task-branch' })
    await expect(api.tasks.update(parent.id, { status: 'Done' })).resolves.toMatchObject({ status: 'Review', branch: 'task-branch', completion: { kind: 'closed-without-merge' } })
    expect(blockers()).toHaveLength(1)
    run('push', '-q', 'origin', 'task-branch:main')
    expect(run('rev-parse', 'main')).not.toBe(head)
    const completion = { kind: 'branch-in-main', branch: 'task-branch', head }
    const saved = await api.tasks.update(parent.id, { status: 'Done' })
    expect(saved).toMatchObject({ status: 'Done', completion })
    expect(saved.reviewNotice).toBeUndefined()
    run('switch', '-q', 'main')
    run('branch', '-D', 'task-branch')
    expect(ctx.projects.task(parent.id)?.completion).toEqual(completion)
    expect(blockers()).toEqual([])
  } finally { await dispose() }
})

it('completes a task without a branch or pull request as before', async () => {
  const { api, parent, blockers, dispose } = await taskBoard()
  try {
    const saved = await api.tasks.update(parent.id, { status: 'Done' })
    expect(saved.status).toBe('Done')
    expect(saved.completion).toBeUndefined()
    expect(blockers()).toEqual([])
  } finally { await dispose() }
})

it('preserves the status when saving an already completed card on a computer without the owner checkout', async () => {
  const { ctx, api, parent, dispose } = await taskBoard()
  try {
    ctx.projects.record(parent.id, { status: 'Done', branch: 'owner-branch' })
    const ownership = vi.spyOn(ctx.projects, 'owns').mockReturnValue(false)
    try {
      await expect(api.tasks.update(parent.id, { status: 'Done', name: 'Saved on a peer' })).resolves.toMatchObject({
        status: 'Done', name: 'Saved on a peer', branch: 'owner-branch',
      })
    } finally { ownership.mockRestore() }
  } finally { await dispose() }
})

it.each([undefined, false, true])('keeps the predecessor readable until the person frees its waits (%s)', async freeWaiters => {
  const { ctx, api, project, parent, child, blockers, dispose } = await taskBoard()
  try {
    const other = ctx.projects.createTask({ projectId: project.id, name: 'Another prerequisite' })
    ctx.projects.updateTask(child.id, { parents: [parent.id, other.id] })
    const crossProject = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Console' })
    const outside = ctx.projects.createTask({ projectId: crossProject.id, name: 'Connect',
      outsideWaits: [{ projectId: project.id, task: parent.id }] })
    await api.tasks.remove(parent.id, freeWaiters)
    const kept = ctx.projects.task(parent.id)
    if (freeWaiters) expect(kept).toBeUndefined()
    else {
      expect(kept).toMatchObject({ status: 'Review', reviewNotice: 'Closed without merge' })
      expect(ctx.oplog.get(`project:${project.id}`, 'task', parent.id)).toMatchObject({ status: 'Review' })
      expect(ctx.oplog.get(`project:${project.id}`, 'task', parent.id)?.deleted).toBeUndefined()
    }
    expect(blockers()?.map(wait => wait.id)).toEqual(freeWaiters ? [other.id] : [parent.id, other.id])
    expect(waitingFor(ctx.projects.board(project.id).filter(task => task.status !== 'Done')).get(child.id)?.map(wait => wait.id))
      .toEqual(freeWaiters ? [other.id] : [parent.id, other.id])
    expect(ctx.projects.task(outside.id)?.outsideWaits?.map(wait => wait.taskId)).toEqual(freeWaiters ? undefined : [parent.id])
    await api.tasks.update(child.id, { parents: [other.id] })
    expect(blockers()?.map(wait => wait.id)).toEqual([other.id])
    if (!freeWaiters) {
      await api.tasks.update(outside.id, { outsideWaits: [] })
      await api.tasks.remove(parent.id, false)
      expect(ctx.projects.task(parent.id)).toBeUndefined()
    }
  } finally { await dispose() }
})

it('removes only authorized waits and keeps the predecessor visible when another wait cannot be cleared', async () => {
  const { ctx, project, parent, child, blockers, dispose } = await taskBoard()
  try {
    const restricted = ctx.projects.createTask({ projectId: project.id, name: 'Protected waiter', parents: [parent.id] })
    ctx.projects.removeTask(parent.id, true, waiter => waiter.id === child.id)
    expect(blockers()).toEqual([])
    expect(waitingFor(ctx.projects.board(project.id)).get(restricted.id)?.map(wait => wait.id)).toEqual([parent.id])
    expect(ctx.projects.task(parent.id)).toMatchObject({ status: 'Review' })
  } finally { await dispose() }
})
