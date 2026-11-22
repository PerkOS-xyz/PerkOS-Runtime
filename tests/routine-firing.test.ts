import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, assert, beforeEach, expect, it, vi } from 'vitest'
import type { Routine } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { watchRoutines } from '../src/main/core/routines'
import { Runtimes } from '../src/main/core/runtimes'
import { sharedData } from './shared-data'

const hour = 3_600_000
let ctx: Context
let dataDir: string
let draft: Omit<Routine, 'id' | 'createdAt'>

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-routine-firing-'))
  ctx = new Context()
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(ProjectChat)
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Operations' })
  const agent = ctx.bots.create({ name: 'Builder', role: 'developer', runtime: 'free', model: '', instructions: '' })
  draft = {
    projectId: project.id, name: 'Check status', prompt: 'Read the report', acceptance: 'Summarize changes',
    agentId: agent.id, ownerNode: ctx.nodes.self().id, every: { kind: 'hours', hours: 1 }, enabled: true,
  }
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(new Date(2026, 10, 16, 8))
  watchRoutines(ctx)
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.useRealTimers()
  rmSync(dataDir, { recursive: true, force: true })
})

it('records a pinned task when due, skips an open task, and fires again once it is Done', () => {
  const write = vi.spyOn(ctx.log, 'write')
  const routine = ctx.projects.saveRoutine(draft)
  vi.advanceTimersByTime(hour - 60_000)
  expect(ctx.projects.board(draft.projectId)).toEqual([])
  vi.advanceTimersByTime(60_000)

  const firstRun = routine.createdAt + hour
  const [first] = ctx.projects.board(draft.projectId)
  assert(first)
  const stamp = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' }).format(firstRun)
  expect(first).toMatchObject({
    name: `Check status (${stamp})`, prompt: draft.prompt, acceptance: draft.acceptance, status: 'Backlog',
    agentId: draft.agentId, ownerNode: draft.ownerNode, pin: { nodeId: draft.ownerNode, agentId: draft.agentId },
  })
  expect(ctx.projects.routines(draft.projectId)).toEqual([{ ...routine, lastRunAt: firstRun, lastTaskId: first.id }])
  expect(write).toHaveBeenCalledWith('info', 'routine.fired', expect.objectContaining({ taskCode: first.code }))

  vi.advanceTimersByTime(hour)
  expect(ctx.projects.board(draft.projectId)).toHaveLength(1)
  expect(write).toHaveBeenCalledWith('info', 'routine.skipped', expect.objectContaining({
    taskId: first.id, data: { routineId: routine.id, reason: 'Previous task is still open.' },
  }))
  ctx.projects.record(first.id, { status: 'Done' })
  vi.advanceTimersByTime(60_000)
  const [, second] = ctx.projects.board(draft.projectId)
  assert(second)
  expect(second).toMatchObject({ status: 'Backlog', agentId: draft.agentId })
  expect(ctx.projects.routines(draft.projectId)).toEqual([{ ...routine, lastRunAt: Date.now(), lastTaskId: second.id }])
})

it('ignores disabled and remote-owned routines', () => {
  ctx.projects.saveRoutine({ ...draft, enabled: false })
  ctx.projects.saveRoutine({ ...draft, ownerNode: 'other-computer' })
  vi.advanceTimersByTime(2 * hour)
  expect(ctx.projects.board(draft.projectId)).toEqual([])
})

it('disables a routine with a deleted agent and posts one project chat message', () => {
  const routine = ctx.projects.saveRoutine(draft)
  ctx.bots.remove(draft.agentId)
  vi.advanceTimersByTime(2 * hour)
  expect(ctx.projects.board(draft.projectId)).toEqual([])
  expect(ctx.projects.routines(draft.projectId)).toEqual([{ ...routine, enabled: false }])
  expect(ctx.projectChat.history(draft.projectId).map(message => message.content))
    .toEqual(['Check status was turned off: its agent no longer exists.'])
})
