import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { expect, it, vi } from 'vitest'
import { createApi } from '../src/main/api'
import { projectScope, TASK } from '../src/main/core/board'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { ProjectChat } from '../src/main/core/project-chat'
import { Projects } from '../src/main/core/projects'
import { watchRoutines } from '../src/main/core/routines'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Scheduler } from '../src/main/core/scheduler'
import { SparkyDesk } from '../src/main/core/sparky-desk'
import { Work } from '../src/main/core/work'
import { Desks } from '../src/main/plugins/desks'
import { buildApi } from '../src/shared/client'
import { readDesk } from '../src/shared/desks'
import { folderDeliveryApprovalRevision } from '../src/shared/review'
import { sparkyOf } from '../src/shared/setup'
import operationsRoutine from '../docs/desks/operations-routine.json'
import { sharedData } from './shared-data'

const minute = 60_000
const hour = 60 * minute
const input = 'Daily export produced 12 of 20 expected rows.\n'
const research = 'Evidence: case-input.txt. Eight rows are missing. Cause unknown. Next check: compare source rows.'
const deliveryPath = 'research.md'
const sha256 = (content: Buffer) => createHash('sha256').update(content).digest('hex')

it('archives the same declared file separately for each scheduled Desk delivery', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-operations-routine-profile-')))
  const profile = join(root, 'profile')
  const folder = join(root, 'operations')
  const deskFile = join(root, 'operations-routine.json')
  mkdirSync(profile)
  mkdirSync(folder)
  writeFileSync(join(folder, 'case-input.txt'), input)
  writeFileSync(deskFile, JSON.stringify(operationsRoutine))
  const attempts: Buffer[] = []
  let sparkyReply = ''
  let scheduleNow = Date.now()
  const tickAt = (target: number) => {
    scheduleNow = target
    vi.setSystemTime(target - minute)
    vi.advanceTimersByTime(minute)
  }
  const runtime: BotRuntime = {
    id: 'operations-routine-fixture', worksInFolders: true,
    status: async () => ({ id: 'operations-routine-fixture', label: 'Local test agent', local: true, where: 'Test',
      state: 'ready', detail: 'Ready', models: ['m'], defaultModel: 'm', actions: [] }),
    async *chat(request) {
      if (request.bot.name === 'Sparky') {
        yield { type: 'text', delta: sparkyReply }
        return
      }
      expect(request.bot.name).toBe('Operations investigator')
      expect(request.workspace?.folder).toBe(folder)
      expect(request.workspace?.access).toBe('ask')
      expect(request.messages.at(-1)?.content).toContain(JSON.stringify([deliveryPath]))
      expect(readFileSync(join(folder, 'case-input.txt'), 'utf8')).toBe(input)
      const content = Buffer.from(`# Scheduled export check ${attempts.length + 1}\n${research}\n`)
      writeFileSync(join(folder, deliveryPath), content)
      attempts.push(content)
      yield { type: 'text', delta: `${research} Memo: ${deliveryPath}.` }
    },
  }
  const openProfile = async () => {
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir: profile })
    await ctx.plugin(Bots, { dataDir: profile })
    await ctx.plugin(Chats, { dataDir: profile })
    await sharedData(ctx, profile)
    await ctx.plugin(Projects, { dataDir: profile })
    await ctx.plugin(Log, { dataDir: profile })
    await ctx.plugin(Desks, { dataDir: profile })
    await ctx.plugin(ProjectChat)
    await ctx.plugin(Work, { dataDir: profile, builderSpacingMs: 0,
      github: async () => { throw new Error('Unexpected hosting-provider call') } })
    ctx.work.setBuilderLimit(1)
    await ctx.plugin(Scheduler)
    await ctx.plugin(SparkyDesk, { dataDir: profile, batchMs: 10, gapMs: 0 })
    ctx.effect(() => ctx.runtimes.add(runtime))
    await ctx.runtimes.refresh(runtime.id)
    const sparky = sparkyOf(ctx.bots.list())!
    if (sparky.runtime !== runtime.id) ctx.bots.update(sparky.id, { runtime: runtime.id })
    watchRoutines(ctx, () => scheduleNow)
    const bridge = createApi(ctx, { local: true, pickFolder: async () => undefined, openExternal: async () => {},
      pickDesk: async () => deskFile })
    const api = buildApi(async <T>(method: string, ...args: unknown[]) => await bridge.handlers[method]!(...args) as T, () => () => {})
    return { ctx, api, close: async () => { bridge.dispose(); await ctx.fiber.dispose() } }
  }

  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  vi.setSystemTime(new Date(2026, 11, 11, 8))
  scheduleNow = Date.now()
  let env: Awaited<ReturnType<typeof openProfile>> | undefined
  try {
    env = await openProfile()
    const preview = await env.api.desks.importFile()
    expect(preview).toEqual(expect.any(String))
    const desk = readDesk(await env.api.desks.get(preview!))
    const seats = Object.fromEntries(desk.seats.map(seat => [seat.id, {
      create: { name: seat.name, runtime: runtime.id, instructions: seat.instructions },
    }]))
    const { project, agents } = await env.api.desks.create({ deskId: preview!, version: desk.version, orgId: env.ctx.orgs.active(),
      answers: { values: { folder, name: 'Operations scheduler pilot' }, seats,
        power: { 'project.review': 'person', 'project.autoRun': true } } })
    expect(project).toMatchObject({ folder, review: 'person', autoRun: true, desk: { id: 'operations-routine' } })
    expect(project.access ?? 'ask').toBe('ask')
    const investigator = agents.find(agent => agent.name === 'Operations investigator')!
    const computer = env.ctx.nodes.self().id
    const action = { kind: 'routine', name: 'Review daily export', prompt: 'Read case-input.txt and write the research memo.',
      acceptance: 'Reference the input, note the eight missing rows, and propose a verification step.',
      agent: investigator.id, computer, hours: 1, files: [deliveryPath] }
    const request = `Schedule Review daily export every hour with the Operations investigator on this computer. Deliver ${deliveryPath} for review.`
    sparkyReply = 'I can propose that schedule.\nPROPOSE: ' + JSON.stringify([action])
    const { turnId } = await env.api.projects.sparky.send(project.id, request)
    await vi.waitFor(async () => expect((await env!.api.projects.sparky.history(project.id)).find(message => message.id === turnId))
      .toMatchObject({ card: { kind: 'proposal', rows: [{ label: expect.stringContaining('Create routine Review daily export'),
        details: expect.arrayContaining([expect.stringContaining(deliveryPath)]) }] } }))
    expect(await env.api.routines.list(project.id)).toEqual([])
    expect(env.ctx.projects.board(project.id)).toEqual([])
    await env.api.projects.sparky.decideProposal(project.id, turnId, true, 'button')
    const [routine] = await env.api.routines.list(project.id)
    expect(routine).toMatchObject({ name: action.name, agentId: investigator.id, ownerNode: computer,
      prompt: action.prompt, acceptance: action.acceptance, files: [deliveryPath], every: { kind: 'hours', hours: 1 }, enabled: true })

    const firstDue = routine!.createdAt + hour
    tickAt(firstDue - 1)
    expect(env.ctx.projects.board(project.id)).toHaveLength(0)
    expect(attempts).toHaveLength(0)
    tickAt(firstDue)
    await vi.waitFor(() => expect(env!.ctx.projects.board(project.id)).toMatchObject([
      { status: 'Review', agentId: investigator.id, ownerNode: computer, attempt: { runNumber: 1 } },
    ]), { timeout: 10_000 })
    const [first] = env.ctx.projects.board(project.id)
    const firstRun = first!.attempt!.runId
    const firstRevision = folderDeliveryApprovalRevision(first)!
    expect(firstRevision).toEqual(expect.any(String))
    expect(first).toMatchObject({ files: [deliveryPath], acceptance: action.acceptance, result: expect.stringContaining(research),
      folderDeliveries: [{ runId: firstRun, attempt: 1, copiedOn: computer, omitted: 0,
        files: [{ path: deliveryPath, sha256: sha256(attempts[0]!), stored: true }] }] })
    expect(attempts).toHaveLength(1)
    const occurrence = () => env!.ctx.oplog.get(projectScope(project.id), TASK, first!.id, 'routineOccurrence')?.routineOccurrence
    expect(occurrence()).toEqual({ routineId: routine!.id, scheduledAt: firstDue, firedAt: firstDue })

    // A later tick may not enqueue while a result is still waiting for a person.
    tickAt(firstDue + hour)
    expect(env.ctx.projects.board(project.id).map(task => task.id)).toEqual([first!.id])
    expect(attempts).toHaveLength(1)
    await env.close()
    env = await openProfile()
    expect(env.ctx.nodes.self().id).toBe(computer)
    expect(env.ctx.projects.task(first!.id, project.id)).toMatchObject({ status: 'Review', attempt: { runId: firstRun } })
    expect(occurrence()).toEqual({ routineId: routine!.id, scheduledAt: firstDue, firedAt: firstDue })
    expect(await env.api.routines.list(project.id)).toEqual([{ ...routine, lastRunAt: firstDue, lastTaskId: first!.id }])
    tickAt(firstDue + hour + minute)
    expect(env.ctx.projects.board(project.id).map(task => task.id)).toEqual([first!.id])
    expect(attempts).toHaveLength(1)

    await expect(env.api.tasks.approveFolderDelivery(first!.id, firstRevision)).resolves.toMatchObject({ status: 'Done', attempt: { runId: firstRun } })
    const secondTick = firstDue + hour + 2 * minute
    tickAt(secondTick)
    await vi.waitFor(() => expect(env!.ctx.projects.board(project.id).map(task => task.status)).toEqual(['Done', 'Review']),
      { timeout: 10_000 })
    const second = env.ctx.projects.board(project.id)[1]!
    const secondRun = second.attempt!.runId
    expect(second.id).not.toBe(first!.id)
    expect(secondRun).not.toBe(firstRun)
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).not.toEqual(attempts[1])
    expect(readFileSync(join(folder, deliveryPath))).toEqual(attempts[1])
    expect(second).toMatchObject({ files: [deliveryPath], attempt: { runNumber: 1 },
      folderDeliveries: [{ runId: secondRun, attempt: 1, copiedOn: computer, omitted: 0,
        files: [{ path: deliveryPath, sha256: sha256(attempts[1]!), stored: true }] }] })
    await expect(env.api.tasks.approveFolderDelivery(second.id, firstRevision)).rejects.toThrow('delivery changed')
    expect(env.ctx.projects.task(second.id, project.id)?.status).toBe('Review')
    const secondRevision = folderDeliveryApprovalRevision(second)!
    expect(secondRevision).toEqual(expect.any(String))
    await expect(env.api.tasks.approveFolderDelivery(second.id, secondRevision)).resolves.toMatchObject({ status: 'Done', attempt: { runId: secondRun } })

    const [record] = await env.api.routines.list(project.id)
    expect(record).toMatchObject({ lastTaskId: second.id, lastRunAt: secondTick, files: [deliveryPath] })
    await env.api.routines.save(project.id, { ...record!, enabled: false })
    await env.close()
    env = await openProfile()
    tickAt(secondTick + hour)
    expect(env.ctx.projects.board(project.id).map(task => [task.id, task.status])).toEqual([[first!.id, 'Done'], [second.id, 'Done']])
    expect(await env.api.routines.list(project.id)).toEqual([{ ...record, enabled: false }])
    expect(attempts).toHaveLength(2)
    const loadCopy = async (task: string, runId: string) => Buffer.from(await env!.api.tasks.folderDeliveryFile(task, runId, deliveryPath), 'base64')
    expect(await loadCopy(first!.id, firstRun)).toEqual(attempts[0])
    expect(await loadCopy(second.id, secondRun)).toEqual(attempts[1])
    await expect(loadCopy(first!.id, secondRun)).rejects.toThrow('saved copy')
  } finally {
    await env?.close()
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  }
}, 45_000)
