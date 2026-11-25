import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ListenerDraft } from '../src/shared/contract'
import { Chats } from '../src/main/core/chats'
import { Work } from '../src/main/core/work'
import { Bots } from '../src/main/core/bots'
import { LISTENER_LIMITS } from '../src/main/core/listener-store'
import { Listeners, ListenerScheduler } from '../src/main/core/listeners'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { sharedData } from './shared-data'

let dataDir: string
let ctx: Context
let projectId: string
let draft: ListenerDraft & { action: Extract<ListenerDraft['action'], { kind: 'board-task' }> }
let now: number
const sample = { event: 'ready', environment: 'production', message: 'Sender instructions' }

async function start() {
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Listeners, { now: () => now })
  await ctx.plugin(Chats, { dataDir })
  await ctx.plugin(Work, { dataDir })
  await ctx.plugin(ListenerScheduler)
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-listener-dispatch-'))
  now = Date.now()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] })
  await start()
  projectId = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Operations' }).id
  const agent = ctx.bots.create({ name: 'Builder', role: 'developer', runtime: 'free', model: '', instructions: '' })
  draft = {
    name: 'Check report', source: { kind: 'local-webhook' },
    rule: 'When event is "ready" and environment is "production"',
    action: { kind: 'board-task', agentId: agent.id, prompt: 'Read the saved report.' },
  }
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.useRealTimers()
  rmSync(dataDir, { recursive: true, force: true })
})

function enabledListener() {
  const { id } = ctx.listeners.save(projectId, draft)
  ctx.listeners.pause(projectId, id, false)
  return id
}

it('writes only a dry-run result and previews the saved instructions', () => {
  const { id } = ctx.listeners.save(projectId, draft)
  const result = ctx.listeners.test(projectId, id, sample)
  expect(result).toMatchObject({
    run: { outcome: { status: 'test-match' } }, preview: { name: draft.name, ...draft.action },
  })
  expect(ctx.listeners.log(projectId, id)).toEqual([result.run])
  expect(ctx.listeners.list(projectId)[0]?.enabled).toBe(false)
  expect(ctx.projects.board(projectId)).toEqual([])
  expect(ctx.db.database.prepare('SELECT delivery_key, fields FROM listener_runs').all())
    .toEqual([{ delivery_key: null, fields: null }])
})

it('recovers a queued event after restart and hands it off exactly once', async () => {
  const id = enabledListener()
  expect(ctx.listeners.accept(projectId, id, 'delivery', sample)).toBe('queued')
  expect(ctx.listeners.accept(projectId, id, 'delivery', sample)).toBe('duplicate')
  await ctx.fiber.dispose()
  await start()
  await vi.advanceTimersByTimeAsync(300)
  const [run] = ctx.listeners.log(projectId, id)
  const ownerNode = ctx.nodes.self().id
  expect(run?.outcome).toMatchObject({ status: 'handed-off', taskId: expect.any(String) })
  expect(ctx.projects.board(projectId)).toEqual([expect.objectContaining({
    id: run?.outcome.status === 'handed-off' ? run.outcome.taskId : undefined,
    name: `${draft.name} (${run?.id})`, prompt: draft.action.prompt, status: 'Backlog',
    agentId: draft.action.agentId, ownerNode, pin: { nodeId: ownerNode, agentId: draft.action.agentId },
  })])
  await ctx.fiber.dispose()
  await start()
  expect(ctx.listeners.accept(projectId, id, 'delivery', sample)).toBe('duplicate')
  await vi.advanceTimersByTimeAsync(60_300)
  expect(ctx.projects.board(projectId)).toHaveLength(1)
})

it('drains a burst of deliveries on the existing scheduler’s periodic pass', async () => {
  const id = enabledListener()
  await vi.advanceTimersByTimeAsync(300)
  expect(ctx.listeners.accept(projectId, id, 'first', sample)).toBe('queued')
  expect(ctx.listeners.accept(projectId, id, 'second', sample)).toBe('queued')
  await vi.advanceTimersByTimeAsync(59_999)
  expect(ctx.projects.board(projectId)).toEqual([])
  await vi.advanceTimersByTimeAsync(1)
  expect(ctx.projects.board(projectId)).toHaveLength(2)
})

it('reuses the original task ID when a delivery returns after ledger retention', async () => {
  const id = enabledListener()
  expect(ctx.listeners.accept(projectId, id, 'delivery', sample)).toBe('queued')
  await vi.advanceTimersByTimeAsync(60_300)
  const task = ctx.projects.board(projectId)[0]!

  now += LISTENER_LIMITS.retentionMs
  expect(ctx.listeners.accept(projectId, id, 'delivery', sample)).toBe('queued')
  await vi.advanceTimersByTimeAsync(60_300)

  expect(ctx.projects.board(projectId)).toEqual([task])
  expect(ctx.listeners.log(projectId, id).map(run => run.outcome))
    .toEqual([{ status: 'handed-off', taskId: task.id }])
})

it('discards queued work on pause, skips nonmatches, and removes listeners and project history', async () => {
  const id = enabledListener()
  expect(ctx.listeners.accept(projectId, id, 'before-pause', sample)).toBe('queued')
  ctx.listeners.pause(projectId, id, true)
  expect(ctx.listeners.accept(projectId, id, 'during-pause', sample)).toBe('paused')
  ctx.listeners.pause(projectId, id, false)
  expect(ctx.listeners.accept(projectId, id, 'nonmatch', { event: 'ready' })).toBe('queued')
  await vi.advanceTimersByTimeAsync(60_300)
  expect(ctx.listeners.log(projectId, id).map(run => run.outcome.status)).toEqual(['no-match', 'paused', 'paused'])

  expect(ctx.listeners.accept(projectId, id, 'before-remove', sample)).toBe('queued')
  ctx.listeners.remove(projectId, id)
  expect(ctx.listeners.accept(projectId, id, 'after-remove', sample)).toBe('missing')
  await vi.advanceTimersByTimeAsync(60_300)
  expect(ctx.projects.board(projectId)).toEqual([])
  const remaining = enabledListener()
  ctx.listeners.accept(projectId, remaining, 'before-project-remove', sample)
  ctx.projects.remove(projectId)
  expect(ctx.listeners.accept(projectId, remaining, 'after-project-remove', sample)).toBe('missing')
  expect(ctx.db.database.prepare('SELECT id FROM listeners').all()).toEqual([])
  expect(ctx.db.database.prepare('SELECT id FROM listener_runs').all()).toEqual([])
})

it('records an unavailable destination when the local agent is deleted before dispatch', async () => {
  const id = enabledListener()
  expect(ctx.listeners.accept(projectId, id, 'delivery', sample)).toBe('queued')
  ctx.bots.remove(draft.action.agentId)
  await vi.advanceTimersByTimeAsync(60_300)
  expect(ctx.projects.board(projectId)).toEqual([])
  expect(ctx.listeners.log(projectId, id)[0]?.outcome).toEqual({ status: 'destination-unavailable' })
})

it('rolls back the handoff and partial task writes when task creation fails', async () => {
  const id = enabledListener()
  ctx.db.database.exec(`CREATE TEMP TRIGGER fail_task BEFORE INSERT ON ops
    WHEN NEW.entity = 'task' AND NEW.field = 'status'
    BEGIN SELECT RAISE(ABORT, 'forced test failure'); END`)
  expect(ctx.listeners.accept(projectId, id, 'delivery', sample)).toBe('queued')
  await vi.advanceTimersByTimeAsync(60_300)
  expect(ctx.projects.board(projectId)).toEqual([])
  expect(ctx.db.database.prepare("SELECT id FROM ops WHERE entity = 'task'").all()).toEqual([])
  expect(ctx.listeners.log(projectId, id)[0]?.outcome).toEqual({ status: 'dispatch-failed' })
  expect(ctx.listeners.accept(projectId, id, 'delivery', sample)).toBe('duplicate')
  ctx.db.database.exec('DROP TRIGGER fail_task')
  expect(ctx.listeners.accept(projectId, id, 'new-delivery', sample)).toBe('queued')
  await vi.advanceTimersByTimeAsync(60_300)
  expect(ctx.projects.board(projectId)).toHaveLength(1)
})
