import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createApi, type ApiHost } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Work } from '../src/main/core/work'
import { Desks } from '../src/main/plugins/desks'
import { buildApi } from '../src/shared/client'
import { answersOf, firstProblem, firstTaskPreview, firstTaskSeat, startState, withLook } from '../src/shared/desk-wizard'
import { folderDeliveryApprovalRevision } from '../src/shared/review'
import { sharedData } from './shared-data'

async function profile(dataDir: string, dialogs: Partial<Pick<ApiHost, 'pickFolder' | 'pickDesk' | 'saveDesk'>>, runtime?: BotRuntime) {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(Desks, { dataDir, fetcher: async () => { throw new Error('This pilot works offline.') } })
  if (runtime) {
    await ctx.plugin(Chats, { dataDir })
    await ctx.plugin(Work, { dataDir, builderSpacingMs: 0, github: async () => { throw new Error('No external provider in this fixture.') } })
    ctx.effect(() => ctx.runtimes.add(runtime))
    await ctx.runtimes.refresh(runtime.id)
  }
  const local = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {}, ...dialogs })
  onTestFinished(async () => { local.dispose(); await ctx.fiber.dispose() })
  const api = buildApi(<T>(method: string, ...args: unknown[]) => Promise.resolve(local.handlers[method]!(...args)) as Promise<T>, () => () => {})
  return { ctx, api }
}

it('shares a regular project as a portable Desk that can activate on a second profile without inheriting source access', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-exported-activation-')))
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
  const sourceFolder = join(directory, 'source-private-work')
  const parent = join(directory, 'non-worktree-parent')
  // A bare parent stops Git discovery when the system temporary folder sits inside a Git worktree.
  execFileSync('git', ['init', '--bare', '--quiet', parent])
  const workspace = join(parent, 'recipient-work')
  mkdirSync(workspace)
  mkdirSync(sourceFolder)
  const exported = join(directory, 'shared.desk.json')
  const source = await profile(join(directory, 'source'), { saveDesk: async (_name, json) => { writeFileSync(exported, json); return true } })
  const original = await source.api.projects.create({ orgId: source.ctx.orgs.active(), name: 'Intake board', goal: 'Record the next action.' })
  source.ctx.projects.setFolder(original.id, sourceFolder)
  source.ctx.projects.setAccess(original.id, 'full')
  source.ctx.projects.setAllowed(original.id, ['source-only-command'])
  expect(source.ctx.projects.project(original.id)?.desk).toBeUndefined()
  const preview = await source.api.projects.previewDeskExport(original.id, {})
  expect(preview.json).not.toContain(sourceFolder)
  expect(preview.json).not.toContain('source-only-command')
  expect(preview.json).not.toContain('project.access')
  expect(preview.json).not.toContain(original.id)
  await expect(source.api.projects.saveDeskExport(original.id, {}, preview.sha256)).resolves.toBe(true)
  expect(readFileSync(exported, 'utf8')).toBe(preview.json)

  const report = 'Next action: verify the sample payload.\n'
  const path = 'intake-note.md'
  const builds: string[] = []
  const runtime: BotRuntime = {
    id: 'desk-export-fixture', worksInFolders: true, accessLevels: ['ask'],
    async status() { return { id: this.id, label: 'Fixture', state: 'ready', local: true, where: 'In this test', detail: 'Ready', models: ['fixture'], defaultModel: 'fixture', actions: [] } },
    async *chat(request) {
      expect(request.workspace?.folder).toBe(workspace)
      expect(request.workspace?.access).toBe('ask')
      expect(request.workspace?.allow ?? []).not.toContain('source-only-command')
      builds.push(request.bot.id)
      writeFileSync(join(workspace, path), report)
      yield { type: 'text', delta: 'The intake note is ready for Review.' }
    },
  }
  let picked = exported
  const recipient = await profile(join(directory, 'recipient'), { pickDesk: async () => picked, pickFolder: async () => workspace }, runtime)
  const deskId = await recipient.api.desks.importFile()
  if (deskId === undefined) throw new Error('The recipient did not import the Desk.')
  const desk = await recipient.api.desks.get(deskId)
  const orgId = recipient.ctx.orgs.active()
  const bots = recipient.ctx.bots.list()
  const runtimes = recipient.ctx.runtimes.known()
  const state = startState(desk, bots, runtimes, orgId, { name: 'Receiving desk' })
  expect(firstProblem(desk, state, bots, orgId)).toBeUndefined()
  expect(state.values).not.toHaveProperty('folder')
  expect(firstTaskSeat(desk, deskId)?.id).toBe('builder')
  expect(firstTaskPreview(desk, state, bots, runtimes, deskId).problem).toContain('Choose the working folder')
  const firstTask = { requestId: randomUUID(), name: 'Prepare an intake note', prompt: 'Write intake-note.md.', acceptance: 'Name the next action.' }
  const input = { deskId, version: desk.version, orgId }
  await expect(recipient.api.desks.create({ ...input, answers: answersOf(desk, state, true), firstTask })).rejects.toThrow('Choose the working folder')
  expect(recipient.ctx.projects.list()).toEqual([])

  const look = await recipient.api.desks.pickFolder()
  if (!look) throw new Error('Expected a destination folder selected in the recipient window.')
  expect(look).toMatchObject({ repo: false, folder: workspace })
  const configured = withLook(desk, state, look, true)
  const ready = firstTaskPreview(desk, configured, bots, runtimes, deskId)
  expect(ready.problem).toBeUndefined()
  expect(ready.lines).toContainEqual({ label: 'Access', value: 'Ask first' })
  const answer = answersOf(desk, configured, true)
  const create = { ...input, answers: answer, firstTask }
  const made = await recipient.api.desks.create(create)
  const task = made.firstTask!
  expect(made.project).toMatchObject({ folder: workspace, review: 'person', desk: { id: desk.id, version: desk.version } })
  expect(made.project.access ?? 'ask').toBe('ask')
  expect(made.project.allow ?? []).toEqual([])
  expect(task).toMatchObject({ status: 'Backlog', dispatchState: 'held', agentId: made.agents[0]!.id })
  expect(builds).toEqual([])
  expect((await recipient.api.desks.create(create)).firstTask?.id).toBe(task.id)
  expect(recipient.ctx.projects.board(made.project.id)).toHaveLength(1)
  await recipient.api.tasks.update(task.id, { files: [path] })
  await recipient.api.tasks.start(task.id)
  await vi.waitFor(() => expect(recipient.ctx.projects.task(task.id)?.status).toBe('Review'))
  const delivered = recipient.ctx.projects.task(task.id)
  const delivery = delivered?.folderDeliveries?.at(-1)
  expect(delivery).toMatchObject({ runId: delivered?.attempt?.runId, files: [{ path, sha256: createHash('sha256').update(report).digest('hex') }] })
  const revision = folderDeliveryApprovalRevision(delivered)
  if (!revision) throw new Error('Expected the exact saved folder delivery.')
  await expect(recipient.api.tasks.approveFolderDelivery(task.id, revision)).resolves.toMatchObject({ status: 'Done' })
  expect(readFileSync(join(workspace, path), 'utf8')).toBe(report)
  expect(existsSync(join(sourceFolder, path))).toBe(false)
  expect(builds).toEqual([task.agentId])
  await expect(recipient.api.desks.activationSummary()).resolves.toContainEqual({ deskId: desk.id, version: desk.version, created: 1, activated: 1, repeated: 0 })

  // A portable template without a first task may still be used without a folder, including old exports.
  const withoutFolder = await recipient.api.desks.create({ ...input, answers: answersOf(desk, state, true) })
  expect(withoutFolder.project.folder).toBeUndefined()
  expect(withoutFolder.firstTask).toBeUndefined()
  picked = join(directory, 'before-folder-question.desk.json')
  writeFileSync(picked, JSON.stringify({ ...desk, steps: desk.steps.map(step => ({
    ...step, questions: step.questions.filter(question => question.kind !== 'folder'),
  })) }))
  const legacyId = await recipient.api.desks.importFile()
  if (legacyId === undefined) throw new Error('The recipient did not import the older Desk.')
  const legacy = await recipient.api.desks.get(legacyId)
  expect(firstTaskSeat(legacy, legacyId)).toBeUndefined()
  const oldState = startState(legacy, bots, runtimes, orgId, { name: 'Older Desk' })
  const older = await recipient.api.desks.create({ deskId: legacyId, version: legacy.version, orgId, answers: answersOf(legacy, oldState, true) })
  expect(older.project.folder).toBeUndefined()
  expect(older.firstTask).toBeUndefined()
}, 15_000)
