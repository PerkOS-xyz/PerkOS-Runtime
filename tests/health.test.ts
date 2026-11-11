import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Coordinator } from '../src/main/core/coordinator'
import { causeOf, Health } from '../src/main/core/health'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Roster } from '../src/main/core/roster'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { sharedData } from './shared-data'

const machines: Array<{ ctx: Context; dir: string }> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const { ctx, dir } of machines.splice(0)) { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

async function machine(): Promise<{ ctx: Context; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-health-'))
  const ctx = new Context()
  machines.push({ ctx, dir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await ctx.plugin(Chats, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Log, { dataDir: dir })
  await ctx.plugin(Projects, { dataDir: dir })
  await ctx.plugin(Work, { dataDir: dir, github: async () => { throw new Error('Fake GitHub: unexpected call') } })
  await ctx.plugin(Roster)
  await ctx.plugin(Coordinator)
  await ctx.plugin(Health, { dataDir: dir })
  return { ctx, dir }
}

function project(ctx: Context, pushRepo?: string) {
  const made = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  const tasks = [1, 2, 3].map(n => ctx.projects.createTask({ projectId: made.id, name: `Task ${n}`, prompt: 'x', ownerNode: ctx.nodes.self().id }))
  if (pushRepo !== undefined) for (const task of tasks) ctx.projects.record(task.id, { pushRepo })
  return { project: made, tasks }
}

function questions(ctx: Context, projectId: string) {
  return ctx.coordinator.messages(projectId).filter(message => message.kind === 'question' && message.ok !== true)
}

it('treats the same failure with other numbers or ids as one cause', () => {
  expect(causeOf('Diff too large: 31200 chars in 4f60a52')).toBe(causeOf('Diff too large: 30010 chars in cbd8283'))
})

it('tells the person once when no reviewer was reachable 20 times in an hour', async () => {
  const { ctx, dir } = await machine(); const { project: made } = project(ctx)
  for (let n = 0; n < 19; n++) ctx.log.write('warn', 'reviewer.none_reachable', { projectId: made.id })
  expect(questions(ctx, made.id)).toHaveLength(0)
  for (let n = 0; n < 5; n++) ctx.log.write('warn', 'reviewer.none_reachable', { projectId: made.id })
  const found = questions(ctx, made.id)
  expect(found).toHaveLength(1)
  expect(found[0]!.text).toContain('found no reviewer it could reach 20 times in the last hour')
  expect(existsSync(join(dir, 'health', 'reports.jsonl'))).toBe(true)
  expect(readFileSync(join(dir, 'health', 'reports.jsonl'), 'utf8')).toContain('"rule":"no-reviewer"')
})

it('reports a vendor that keeps reading as signed out', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, data: { verdict: 'failed', reason: 'Sign in to Claude Code to use your plan here. You can also run `claude auth login --claudeai` in a terminal.' } })
  expect(questions(ctx, made.id)[0]?.text).toContain('because Claude Code read as signed out')
})

it('counts a repeated failure by different tasks, and skips causes that pass by themselves', async () => {
  const { ctx } = await machine(); const { project: made, tasks } = project(ctx)
  for (let n = 0; n < 5; n++) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: tasks[0]!.id, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.' })
  expect(questions(ctx, made.id)).toHaveLength(0)
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Reviewer timed out.' })
  expect(questions(ctx, made.id)).toHaveLength(0)
  for (const task of tasks.slice(1)) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.' })
  expect(questions(ctx, made.id)[0]?.text).toContain('stopped reviews of 3 different tasks')
})

it("adds a board task with the evidence in the app's own project instead", async () => {
  const { ctx } = await machine()
  ctx.nodes.updateOrigin = 'git@github.com:PerkOS-xyz/PerkOS-Runtime.git'
  const { project: made, tasks } = project(ctx, 'PerkOS-xyz/PerkOS-Runtime')
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.' })
  const fix = ctx.projects.board(made.id).find(task => task.name.startsWith('Fix a repeated failure'))
  expect(fix).toMatchObject({ priority: 'High', ownerNode: ctx.nodes.self().id })
  expect(fix?.prompt).toContain(tasks[0]!.code!)
  expect(questions(ctx, made.id)).toHaveLength(0)
  // Once per cause and version.
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.' })
  expect(ctx.projects.board(made.id).filter(task => task.name.startsWith('Fix a repeated failure'))).toHaveLength(1)
  // A new version does not file the same fix while that one is open.
  const self = ctx.nodes.self.bind(ctx.nodes)
  vi.spyOn(ctx.nodes, 'self').mockImplementation(() => ({ ...self(), version: 'next-version' }))
  for (const task of tasks) ctx.log.write('warn', 'review.failed', { projectId: made.id, taskId: task.id, msg: 'Reviewer returned an invalid verdict. The person needs to review this task.' })
  expect(ctx.projects.board(made.id).filter(task => task.name.startsWith('Fix a repeated failure'))).toHaveLength(1)
})
