import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it } from 'vitest'
import type { Task, TaskProof } from '../src/shared/contract'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { reviewNotices, Told } from '../src/main/notices'
import { screenshotsOf } from '../src/shared/proof'
import { decideNotice, isReviewDecision, noticeLine, reviewExit } from '../src/shared/review-exits'
import { sharedData } from './shared-data'

const folders: string[] = []
afterEach(() => { for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true }) })

async function core(): Promise<Context> {
  const dataDir = mkdtempSync(join(tmpdir(), 'perkos-look-'))
  folders.push(dataDir)
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(ProjectChat)
  return ctx
}

const image = (digit: string) => ({ id: digit.repeat(64), name: `shot-${digit}.png`, width: 1280, height: 800 })
const shots: TaskProof[] = [
  { status: 'passed', label: 'Tests', command: 'npm test', at: 1 },
  { status: 'passed', label: 'Screenshot 1', command: 'npm run shot', at: 1, image: image('1') },
  { status: 'failed', label: 'Screenshot 2', command: 'npm run shot', at: 1 },
  { status: 'passed', label: 'Screenshot 3', command: 'npm run shot', at: 1, image: image('3') },
]

it('says once in the project chat what to look at after the merge, with the screenshots it has', async () => {
  const ctx = await core()
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Project', goal: '' })
  const created = ctx.projects.createTask({ projectId: project.id, name: 'Header' })
  ctx.projects.record(created.id, { pr: 'https://github.com/a/b/pull/4', proof: shots, lookAfterMerge: { note: 'Open the board at 800 px', reviewer: 'Reviewer', at: 5 } })
  const task = ctx.projects.task(created.id)!
  expect(task.lookAfterMerge).toEqual({ note: 'Open the board at 800 px', reviewer: 'Reviewer', at: 5 })
  ctx.projectChat.lookAfterMerge(task)
  ctx.projectChat.lookAfterMerge(task)
  const lines = ctx.projectChat.history(project.id).filter(message => message.content.includes('merged. When you have a moment'))
  expect(lines.map(line => line.content)).toEqual([`${task.code} merged. When you have a moment, look at: Open the board at 800 px. Screenshots: 2 in its checks.`])
  // Without screenshots the line ends with the look.
  const plain = ctx.projects.createTask({ projectId: project.id, name: 'Footer' })
  ctx.projects.record(plain.id, { pr: 'https://github.com/a/b/pull/5', lookAfterMerge: { note: 'Restart and read the footer.', reviewer: 'Reviewer', at: 5 } })
  ctx.projectChat.lookAfterMerge(ctx.projects.task(plain.id)!)
  expect(ctx.projectChat.history(project.id).at(-1)?.content).toBe(`${ctx.projects.task(plain.id)!.code} merged. When you have a moment, look at: Restart and read the footer.`)
  // Clearing it is a write like any other.
  ctx.projects.record(plain.id, { lookAfterMerge: null })
  expect(ctx.projects.task(plain.id)!.lookAfterMerge).toBeUndefined()
  await ctx.fiber.dispose()
})

it('keeps only passing screenshots with images', () => {
  expect(screenshotsOf(shots).map(line => line.label)).toEqual(['Screenshot 1', 'Screenshot 3'])
  expect(screenshotsOf(undefined)).toEqual([])
})

it('makes no notice for a look: it is a report, not a question', () => {
  const task: Task = { id: 't1', projectId: 'p', code: 'TASK-7', name: 'Header', prompt: '', status: 'Review', priority: 'Medium', result: 'Done.', createdAt: 1, updatedAt: 1, reviewedBy: 'Reviewer', dispatchState: 'awaiting_merge', lookAfterMerge: { note: 'Open the board.', reviewer: 'Reviewer', at: 1 } }
  expect(reviewNotices({ projectId: 'p', projectName: 'Launch', tasks: [task], self: 'laptop', hub: true, told: new Told(), seeding: false, review: 'reviewer' })).toEqual([])
})

it('names each decision for the person, and keeps the old look notice', () => {
  expect(decideNotice('money', 'Pay for it?')).toBe('The reviewer asks you to decide (spending money): Pay for it?')
  expect(decideNotice('security', 'x')).toMatch(/^The reviewer asks you to decide \(security\): /)
  expect(decideNotice('direction', 'x')).toMatch(/^The reviewer asks you to decide \(product direction\): /)
  expect(decideNotice('data', 'x')).toMatch(/^The reviewer asks you to decide \(deleting data\): /)
  for (const decision of ['money', 'security', 'direction', 'data'] as const) expect(reviewExit(decideNotice(decision, 'x'))).toEqual({ kind: 'person', reason: 'the reviewer asks you to decide' })
  expect(noticeLine(decideNotice('data', 'Delete the old rows'))).toBe("The reviewer asks you to decide (deleting data): Delete the old rows. Read the reviewer's question, then approve it or send it back with your note.")
  expect(reviewExit('The reviewer asks you to look: the header.')).toEqual({ kind: 'person', reason: 'the reviewer asks you to look' })
  expect(isReviewDecision('money')).toBe(true)
  expect(isReviewDecision('look')).toBe(false)
  expect(isReviewDecision('toString')).toBe(false)
})
