import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { type ApiHost, COORDINATOR_CANNOT_APPROVE, COORDINATOR_NO_AGENTS, createApi, NOT_FOR_AN_AGENT, NOT_FROM_A_DEVICE, VIEW_ONLY } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Log } from '../src/main/core/log'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { Stats, StatsReader, type StatsWorker } from '../src/main/core/stats'
import { fromJson, RemoteAccess } from '../src/main/remote'
import type { Bot, NodeView, ReviewRecord, Routine } from '../src/shared/contract'
import { buildApi } from '../src/shared/client'
import { askingOf, type Asking } from '../src/shared/initiator'
import { callTool } from '../src/coordinator/tools'
import type { Coordinator } from '../src/coordinator/client'
import { personOnlySettings } from '../src/shared/sparky-settings'
import { freePort } from './free-port'
import { sharedData } from './shared-data'

const codex: BotRuntime = {
  id: 'codex',
  status: async () => ({ id: 'codex', label: 'Codex', where: 'In the test', local: false, state: 'ready', detail: 'Ready.', models: ['gpt-5.4', 'gpt-5.5'], defaultModel: 'gpt-5.4', actions: [] }),
  // eslint-disable-next-line require-yield
  async *chat() { throw new Error('Not used') },
}

const remote = { pickFolder: async () => undefined, openExternal: async () => undefined }
const helper = (manageAgents: boolean): ApiHost => ({ local: false, scope: 'coordinate', device: 'Helper', ...(manageAgents ? { manageAgents } : {}), ...remote })

async function computer(dir: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir: dir })
  await ctx.plugin(Bots, { dataDir: dir })
  await sharedData(ctx, dir)
  await ctx.plugin(Log, { dataDir: dir })
  ctx.effect(() => ctx.runtimes.add(codex))
  return ctx
}

let here: Context
let studio: Context
let dirs: string[] = []

/** The journal's agent lines, as `event by computer fields`. */
const journal = async (ctx: Context): Promise<string[]> => (await ctx.log.query({ eventPrefix: 'agent.' })).entries.reverse().map(entry => {
  const data = entry.data as { computer: string; fields: string[] }
  return `${entry.event} ${String(entry.by)} ${data.computer} ${data.fields.join(',')}`
})

/** The agents a computer has besides Sparky, which every computer has. */
const names = (ctx: Context): string[] => ctx.bots.list().map(bot => bot.name).filter(name => name !== 'Sparky')

const call = async (ctx: Context, host: ApiHost, name: string, ...args: unknown[]): Promise<unknown> => {
  const handler = createApi(ctx, host).handlers[name]
  if (handler === undefined) throw new Error(`No handler ${name}`)
  return await handler(...args)
}

beforeEach(async () => {
  dirs = [mkdtempSync(join(tmpdir(), 'perkos-agents-here-')), mkdtempSync(join(tmpdir(), 'perkos-agents-studio-'))]
  here = await computer(dirs[0]!)
  studio = await computer(dirs[1]!)
  const self = here.nodes.self().id
  // The linked computer, as the link carries a call: what is said of who asks crosses as JSON and is read there.
  vi.spyOn(here.nodes, 'list').mockReturnValue([{ id: 'node-studio', name: 'Studio', state: 'online' } as NodeView])
  vi.spyOn(here.nodes, 'call').mockImplementation(async (nodeId: string, method: string, args: unknown[], asking?: Asking) => {
    expect(nodeId).toBe('node-studio')
    const said = askingOf(JSON.parse(JSON.stringify(asking)))
    if (said === undefined) throw new Error('Not said')
    const handler = createApi(studio, { local: false, peer: self, asking: said, ...remote }).handlers[method]
    if (handler === undefined) throw new Error(`Unknown call ${method}.`)
    return JSON.parse(JSON.stringify(await handler(...args) ?? null))
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await here.fiber.dispose()
  await studio.fiber.dispose()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

describe('project routines', () => {
  beforeEach(async () => {
    await here.plugin(Projects, { dataDir: dirs[0]! })
  })

  it('lets the window and acting devices manage routines and lets view-only devices list them', async () => {
    const project = here.projects.create({ orgId: here.orgs.active(), name: 'Runtime' }).id
    const agent = here.bots.create({ name: 'Checker', role: '', runtime: 'codex', model: '', instructions: '' })
    const window = buildApi(async <T>(method: string, ...args: unknown[]) =>
      await call(here, { local: true, ...remote }, method, ...args) as T, () => () => {})
    const view: ApiHost = { local: false, scope: 'view', ...remote }
    const act: ApiHost = { ...view, scope: 'act' }
    const draft = { name: 'Check status', prompt: 'Read the report', agentId: agent.id, ownerNode: here.nodes.self().id, every: { kind: 'hours' as const, hours: 2 }, enabled: true }
    const saved = await window.routines.save(project, draft)
    expect(await window.routines.list(project)).toEqual([saved])
    const edited = await call(here, act, 'routines.save', project, { ...draft, id: saved.id, enabled: false })
    expect(edited).toEqual({ ...saved, enabled: false })
    expect(await call(here, view, 'routines.list', project)).toEqual([edited])
    await expect(call(here, view, 'routines.save', project, draft)).rejects.toThrow(VIEW_ONLY)
    await expect(call(here, view, 'routines.remove', project, saved.id)).rejects.toThrow(VIEW_ONLY)
    await expect(window.routines.save(project, { ...draft, agentId: 'missing' })).rejects.toThrow('That agent does not exist on the selected computer.')
    await call(here, act, 'routines.remove', project, saved.id)
    expect(await window.routines.list(project)).toEqual([])
    const second = await window.routines.save(project, draft)
    await window.routines.remove(project, second.id)
    expect(await window.routines.list(project)).toEqual([])
  })

  it('uses the routine calls through coordinator tools and checks the linked owner for its agent', async () => {
    const project = here.projects.create({ orgId: here.orgs.active(), name: 'Runtime' }).id
    const agent = studio.bots.create({ name: 'Checker', role: '', runtime: 'codex', model: '', instructions: '' })
    const client = { call: (method: string, args: unknown[]) => call(here, helper(false), method, ...args) } as unknown as Coordinator
    const input = { project, name: 'Check status', prompt: 'Read the report', computer: 'node-studio', agent: agent.id }
    await expect(callTool(client, 'routine_save', { ...input, hours: 2, daily: '09:30' })).rejects.toThrow('Provide either hours or a daily time in HH:MM.')
    await expect(callTool(client, 'routine_save', { ...input, agent: 'missing', hours: 2 })).rejects.toThrow('That agent does not exist on the selected computer.')
    const files = ['reports/status.md']
    const linked = vi.mocked(here.nodes.call)
    linked.mockResolvedValueOnce([agent]).mockRejectedValueOnce(new Error('Unknown call'))
    await expect(callTool(client, 'routine_save', { ...input, daily: '09:30', files }))
      .rejects.toThrow('The selected computer could not confirm support for routine delivery files.')
    expect(await callTool(client, 'routine_list', { project })).toEqual([])
    await expect(callTool(client, 'routine_save', { ...input, daily: '09:30', files: ['../status.md'] }))
      .rejects.toThrow('Invalid routine.')
    const saved = await callTool(client, 'routine_save', { ...input, daily: '09:30', files }) as Routine
    expect(saved).toMatchObject({ files, agentId: agent.id, enabled: true, every: { kind: 'daily', hour: 9, minute: 30 } })
    const probes = () => linked.mock.calls.filter(([, method]) => method === 'routines.supportsDeliveryFiles').length
    const previousProbes = probes()
    const edited = await callTool(client, 'routine_save', { ...input, routine: saved.id, hours: 2, enabled: false })
    expect(edited).toEqual({ ...saved, enabled: false, every: { kind: 'hours', hours: 2 } })
    expect(probes()).toBe(previousProbes)
    expect(await callTool(client, 'routine_list', { project })).toEqual([edited])
    const cleared = await callTool(client, 'routine_save', { ...input, routine: saved.id, hours: 2, enabled: false, files: [] })
    expect(cleared).toEqual({ ...saved, enabled: false, every: { kind: 'hours', hours: 2 }, files: [] })
    await callTool(client, 'routine_remove', { project, routine: saved.id })
    expect(await callTool(client, 'routine_list', { project })).toEqual([])
  })
})

describe('a coordinator creating and editing agents', () => {
  it('is refused while the switch is off, here and on a linked computer', async () => {
    const cook = here.bots.create({ name: 'Cook', role: '', runtime: 'codex', model: '', instructions: '' })
    await expect(call(here, helper(false), 'bots.create', { name: 'Builder', role: 'builder', runtime: 'codex' })).rejects.toThrow(COORDINATOR_NO_AGENTS)
    await expect(call(here, helper(false), 'bots.update', cook.id, { model: 'gpt-5.5' })).rejects.toThrow(COORDINATOR_NO_AGENTS)
    await expect(call(here, helper(false), 'nodes.call', 'node-studio', 'bots.create', [{ name: 'Builder', role: 'builder', runtime: 'codex' }])).rejects.toThrow(COORDINATOR_NO_AGENTS)
    // The linked computer refuses it too, when it is not told the person allowed it.
    const asking: Asking = { for: { kind: 'coordinator', name: 'Helper' }, scope: 'coordinate' }
    await expect(call(studio, { local: false, peer: 'node-here', asking, ...remote }, 'bots.create', { name: 'Builder', role: 'builder', runtime: 'codex' })).rejects.toThrow(COORDINATOR_NO_AGENTS)
    expect(names(here)).toEqual(['Cook'])
    expect(names(studio)).toEqual([])
    expect(here.bots.get(cook.id)?.model).toBe('')
  })

  it('creates an agent here and on a linked computer, updates its model, and the journals keep who did it', async () => {
    const host = helper(true)
    const builder = await call(here, host, 'bots.create', { name: 'Builder', role: 'builder', runtime: 'codex', dailyTokens: 50_000 }) as Bot
    expect(here.bots.get(builder.id)).toMatchObject({ name: 'Builder', role: 'builder', runtime: 'codex', model: '', dailyTokens: 50_000 })
    const updated = await call(here, host, 'bots.update', builder.id, { model: 'gpt-5.5', name: 'Builder' }) as Bot
    expect(updated.model).toBe('gpt-5.5')
    const self = here.nodes.self().name

    const remoteBuilder = await call(here, host, 'nodes.call', 'node-studio', 'bots.create', [{ name: 'Studio builder', role: 'builder', runtime: 'codex' }]) as Bot
    expect(studio.bots.get(remoteBuilder.id)).toMatchObject({ name: 'Studio builder', runtime: 'codex', model: '' })
    await call(here, host, 'nodes.call', 'node-studio', 'bots.update', [remoteBuilder.id, { name: 'Studio builder', model: 'gpt-5.5' }])
    expect(studio.bots.get(remoteBuilder.id)?.model).toBe('gpt-5.5')
    expect(names(here)).toEqual(['Builder'])

    expect((await journal(here))).toEqual([
      `agent.created coordinator:Helper ${self} name,role,runtime,daily_limit`,
      // The name was sent as it was: only the model changed.
      `agent.updated coordinator:Helper ${self} model`,
      'agent.created coordinator:Helper Studio name,role,runtime',
      // Here as there: the name was resent unchanged, so only the model is journalled.
      'agent.updated coordinator:Helper Studio model',
    ])
    const hereId = here.nodes.self().id
    const studioName = studio.nodes.self().name
    expect((await journal(studio))).toEqual([
      `agent.created computer:${hereId}/coordinator:Helper ${studioName} name,role,runtime`,
      `agent.updated computer:${hereId}/coordinator:Helper ${studioName} model`,
    ])
  })

  it('refuses other fields and a model not in the computer\'s list, with the list', async () => {
    const host = helper(true)
    const cook = here.bots.create({ name: 'Cook', role: '', runtime: 'codex', model: '', instructions: '' })
    for (const field of ['id', 'orgId', 'access', 'review']) {
      await expect(call(here, host, 'bots.update', cook.id, { [field]: 'x' })).rejects.toThrow(`A coordinator cannot set ${field}.`)
      await expect(call(here, host, 'bots.create', { name: 'Builder', role: '', runtime: 'codex', [field]: 'x' })).rejects.toThrow(`A coordinator cannot set ${field}.`)
    }
    await expect(call(here, host, 'bots.update', cook.id, { avatar: 2 })).rejects.toThrow('A coordinator cannot set avatar.')
    await expect(call(here, host, 'bots.create', { name: 'B', role: '', runtime: 'codex', avatar: 'https://example.invalid/avatar.jpg' })).rejects.toThrow('Choose an avatar from the PerkOS catalog.')
    await expect(call(here, host, 'bots.create', { name: 'B', role: '', runtime: 'codex', effort: 'unavailable' })).rejects.toThrow('Choose a reasoning effort supported by this model.')
    await expect(call(here, host, 'bots.update', cook.id, { model: 'gpt-9' })).rejects.toThrow('Codex on this computer has no model gpt-9. Choose one of: gpt-5.4, gpt-5.5')
    await expect(call(here, host, 'nodes.call', 'node-studio', 'bots.create', [{ name: 'B', role: '', runtime: 'codex', model: 'gpt-9' }])).rejects.toThrow('Choose one of: gpt-5.4, gpt-5.5')
    await expect(call(here, host, 'bots.create', { name: 'B', role: '', runtime: 'claude' })).rejects.toThrow('This computer has no runtime claude. Choose one of: codex.')
    expect(names(here)).toEqual(['Cook'])
    expect(names(studio)).toEqual([])
    expect((await journal(here))).toEqual([])
  })

  it('persists a catalog avatar when a permitted device creates an agent on a linked computer', async () => {
    const host = helper(true)
    await expect(call(here, host, 'nodes.call', 'node-studio', 'bots.creationOptions', [])).resolves.toMatchObject({ avatar: true })
    const draft = { name: 'Builder', role: 'builder', runtime: 'codex', model: 'gpt-5.5', avatar: 22, dailyTokens: 50_000, instructions: 'Review changes.' }
    await expect(call(here, host, 'nodes.call', 'node-studio', 'bots.create', [draft])).resolves.toMatchObject(draft)
    expect(studio.bots.list().find(bot => bot.name === draft.name)).toMatchObject(draft)
    expect(names(here)).toEqual([])
  })

  it('keeps every other device out, and removing agents, access, folders and Git for every device', async () => {
    const cook = here.bots.create({ name: 'Cook', role: '', runtime: 'codex', model: '', instructions: '' })
    const view: ApiHost = { local: false, scope: 'view', device: 'Phone', manageAgents: true, ...remote }
    const act: ApiHost = { local: false, scope: 'act', device: 'Tablet', manageAgents: true, ...remote }
    await expect(call(here, view, 'bots.create', { name: 'B', role: '', runtime: 'codex' })).rejects.toThrow(VIEW_ONLY)
    await expect(call(here, view, 'bots.update', cook.id, { model: 'gpt-5.5' })).rejects.toThrow(VIEW_ONLY)
    await expect(call(here, act, 'bots.create', { name: 'B', role: '', runtime: 'codex' })).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(call(here, act, 'bots.update', cook.id, { model: 'gpt-5.5' })).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(call(here, act, 'nodes.call', 'node-studio', 'bots.create', [{ name: 'B', role: '', runtime: 'codex' }])).rejects.toThrow(NOT_FROM_A_DEVICE)
    const host = helper(true)
    await expect(call(here, host, 'bots.remove', cook.id)).rejects.toThrow(NOT_FROM_A_DEVICE)
    await expect(call(here, host, 'nodes.call', 'node-studio', 'bots.remove', ['x'])).rejects.toThrow(NOT_FROM_A_DEVICE)
    for (const method of ['chats.setAccess', 'projects.setAccess', 'projects.setAllowed', 'chats.setFolderPath', 'projects.setFolderPath', 'projects.git.commit', 'projects.git.push']) {
      await expect(call(here, host, method, 'id', 'x')).rejects.toThrow(NOT_FROM_A_DEVICE)
    }
    // A linked computer does not take the word of one that says an act device may manage agents.
    expect(askingOf({ for: { kind: 'person', device: 'Tablet' }, scope: 'act', agents: true })).toBeUndefined()
    expect(names(here)).toEqual(['Cook'])
  })

  it('offers the tools: list_runtimes, agent_create and agent_update, here and on a linked computer', async () => {
    const calls: Array<[string, unknown[]]> = []
    const api = createApi(here, helper(true)).handlers
    const client = { call: async (method: string, args: unknown[] = []) => { calls.push([method, args]); return api[method]!(...args) } } as unknown as Coordinator
    expect(await callTool(client, 'list_runtimes', {})).toMatchObject({ runtimes: [{ id: 'codex', models: ['gpt-5.4', 'gpt-5.5'], default_model: 'gpt-5.4' }] })
    expect(await callTool(client, 'list_runtimes', { computer: 'node-studio' })).toMatchObject({ computer: 'node-studio', runtimes: [{ id: 'codex' }] })
    const made = await callTool(client, 'agent_create', { computer: 'node-studio', name: 'Builder', role: 'builder', runtime: 'codex', daily_limit: 80_000 }) as { id: string }
    expect(studio.bots.get(made.id)).toMatchObject({ name: 'Builder', dailyTokens: 80_000 })
    expect(await callTool(client, 'agent_update', { computer: 'node-studio', agent: 'Builder', model: 'gpt-5.5' })).toMatchObject({ id: made.id, model: 'gpt-5.5' })
    const local = await callTool(client, 'agent_create', { name: 'Cook', role: 'cook', runtime: 'codex' }) as { id: string }
    expect(here.bots.get(local.id)?.name).toBe('Cook')
    await expect(callTool(client, 'agent_update', { agent: 'Cook', avatar: 'x' })).rejects.toThrow('Remove unknown field avatar.')
    expect(calls.filter(([method]) => method === 'nodes.call').map(([, args]) => args[1])).toEqual(['runtimes.list', 'bots.create', 'bots.list', 'bots.update'])
  })
})

describe('coordinator project settings and cycles', () => {
  let client: Coordinator
  let project: string

  beforeEach(async () => {
    await here.plugin(Projects, { dataDir: dirs[0]! })
    project = here.projects.create({ orgId: here.orgs.active(), name: 'Runtime' }).id
    const api = createApi(here, helper(false)).handlers
    client = { call: async (method: string, args: unknown[] = []) => api[method]!(...fromJson(JSON.parse(JSON.stringify(args)))) } as unknown as Coordinator
  })

  it('reads project settings and journals the settings the device changes directly', async () => {
    const before = here.projects.setMergePolicy(project, ['private/**'], 700, 80_000, 12)
    const { id: nodeId } = here.nodes.self()
    const agent = here.bots.create({ name: 'Merger', role: 'merger', runtime: 'codex', model: '', instructions: '' })
    expect(await callTool(client, 'project_settings', { project })).toEqual({
      project, currentCycle: 1, review: 'reviewer', reviewLimit: 5, reviewRoundLimit: 3,
      router: null, routerMoves: false, merger: null, mergeAfterApproval: false, mergeTrain: true, autoRun: false,
      excludedBuildAgents: [], excludedReviewAgents: [],
      mergeMaxLines: 700, mergeMaxDiff: 80_000, checkMinutes: 12, selfRepair: true, rebalanceWaiting: true, learnAlone: true,
    })

    await expect(callTool(client, 'project_set_setting', { project, field: 'router', value: 'here' }))
      .rejects.toThrow('PerkOS Runtime window')
    const changes = {
      reviewLimit: 0, reviewRoundLimit: 4,
      selfRepair: false, rebalanceWaiting: false, learnAlone: false, autoRun: true,
      excludedBuildAgents: [nodeId + ':' + agent.id], excludedReviewAgents: [nodeId + ':reviewer'],
    }
    for (const [field, value] of Object.entries(changes)) {
      await callTool(client, 'project_set_setting', { project, field, value })
    }
    expect(await callTool(client, 'project_settings', { project })).toMatchObject({
      ...changes, review: 'reviewer', router: null, merger: null, mergeAfterApproval: false,
      mergeMaxLines: 700, mergeMaxDiff: 80_000, checkMinutes: 12,
    })
    expect(here.projects.project(project)).toMatchObject({ mergeSensitivePaths: ['private/**'], excludedBuildAgents: changes.excludedBuildAgents })
    expect(here.projects.project(project)?.access).toBe(before.access)
    await expect(callTool(client, 'project_set_setting', { project, field: 'router', value: 'nobody' })).rejects.toThrow('PerkOS Runtime window')
    await expect(callTool(client, 'project_set_setting', { project, field: 'excludedBuildAgents', value: [] })).resolves.toMatchObject({ excludedBuildAgents: [] })
    const entries = (await here.log.query({ projectId: project, eventPrefix: 'project.setting_changed' })).entries
    expect(entries).toHaveLength(Object.keys(changes).length + 1)
    for (const [field, value] of Object.entries(changes)) {
      expect(entries).toContainEqual(expect.objectContaining({ by: 'coordinator:Helper', data: { field, value } }))
    }
  })

  it('carries unfinished tasks to the next cycle and refuses a stale retry', async () => {
    const done = here.projects.createTask({ projectId: project, name: 'Finished', status: 'Done' })
    const pending = here.projects.createTask({ projectId: project, name: 'Pending' })
    await expect(callTool(client, 'cycle_close', { project, cycle: 1 })).resolves.toEqual({ closedCycle: 1, currentCycle: 2 })
    await expect(callTool(client, 'cycle_close', { project, cycle: 1 })).rejects.toThrow('current open cycle')
    expect(here.projects.task(done.id)?.cycleId).toBe(done.cycleId)
    expect(here.projects.task(pending.id)?.cycleId).toBe(here.projects.project(project)?.currentCycleId)
    expect((await here.log.query({ projectId: project, eventPrefix: 'project.cycle_closed' })).entries).toEqual([
      expect.objectContaining({ by: 'coordinator:Helper', data: { cycle: 1 } }),
    ])
  })

  it('checks scope and refuses privileged fields and invalid changes without writing', async () => {
    const before = here.projects.project(project)
    const change = (field: string, value: unknown) => callTool(client, 'project_set_setting', { project, field, value })
    const host = helper(false)
    const view: ApiHost = { ...host, scope: 'view' }
    const agent: ApiHost = { ...remote, local: false, peer: 'peer', asking: { for: { kind: 'agent', agentId: 'builder' } } }
    await expect(call(here, view, 'projects.getSettings', project)).resolves.toMatchObject({ project })
    for (const [device, refusal] of [[view, VIEW_ONLY], [{ ...host, scope: 'act' }, NOT_FROM_A_DEVICE], [agent, NOT_FOR_AN_AGENT]] as const) {
      await expect(call(here, device, 'projects.closeCurrentCycle', project, 1)).rejects.toThrow(refusal)
      await expect(call(here, device, 'projects.changeSetting', project, { field: 'review', value: 'person' })).rejects.toThrow(refusal)
    }
    for (const field of ['access', 'allow', 'allowedCommands', 'folder', 'mergeSensitivePaths', 'routerSettings']) {
      await expect(change(field, 'full')).rejects.toThrow(personOnlySettings)
      await expect(call(here, host, 'projects.changeSetting', project, { field, value: 'full' })).rejects.toThrow(personOnlySettings)
    }
    await expect(call(here, host, 'projects.changeSetting', project, { field: 'review', value: 'person', access: 'full' })).rejects.toThrow(personOnlySettings)
    await expect(call(here, host, 'projects.setReview', project, 'person')).rejects.toThrow(COORDINATOR_CANNOT_APPROVE)
    await expect(call(here, host, 'projects.setMergePolicy', project, [], 100)).rejects.toThrow(COORDINATOR_CANNOT_APPROVE)
    await expect(change('mergeTrain', false)).rejects.toThrow(personOnlySettings)
    await expect(call(here, host, 'projects.changeSetting', project, { field: 'mergeTrain', value: false })).rejects.toThrow(personOnlySettings)
    await expect(call(here, host, 'tasks.approve', 'task')).rejects.toThrow(COORDINATOR_CANNOT_APPROVE)
    await expect(change('merger', { nodeId: 'missing', agentId: 'missing' })).rejects.toThrow('available merging agent')
    await expect(change('routerMoves', true)).rejects.toThrow('routing computer first')
    await expect(change('checkMinutes', 4)).rejects.toThrow('Invalid value')
    await expect(change('autoRun', 'true')).rejects.toThrow('Invalid value')
    await expect(change('excludedBuildAgents', ['studio:builder', 'missing-computer'])).rejects.toThrow('Invalid value for excludedBuildAgents')
    await expect(callTool(client, 'cycle_close', { project, cycle: 1.5 })).rejects.toThrow('valid cycle')
    expect(here.projects.project(project)).toEqual(before)
    expect((await here.log.query({ projectId: project, eventPrefix: 'project.' })).entries).toEqual([])
  })
})

describe('the coordinator self-repair score', () => {
  let client: Coordinator
  let projectId: string
  let worker: StatsWorker

  beforeAll(async () => {
    // Compile once so each fixture starts a real worker without loading TypeScript on its first read.
    const { build } = await import('vite')
    const result = await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        ssr: fileURLToPath(new URL('../src/main/core/stats-worker.ts', import.meta.url)),
        write: false,
        rolldownOptions: { output: { format: 'cjs', codeSplitting: false } },
      },
    })
    const output = Array.isArray(result) ? result[0] : result
    const entry = output && 'output' in output && output.output.find(chunk => chunk.type === 'chunk' && chunk.isEntry)
    if (!entry || entry.type !== 'chunk') throw new Error('Statistics worker bundle has no entry.')
    worker = options => new Worker(entry.code, { ...options, eval: true })
  })

  beforeEach(async () => {
    for (const [index, ctx] of [here, studio].entries()) {
      const dataDir = dirs[index]!
      await ctx.plugin(Projects, { dataDir })
      await ctx.plugin(Stats, { dataDir, worker })
    }
    // Finish the fixture's board publication before any test spies on board reads.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      projectId = here.projects.create({ orgId: here.orgs.active(), name: 'Runtime', goal: '' }).id
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      await vi.runAllTimersAsync()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
    here.log.write('info', 'repair.retried', { projectId, taskId: 'local-task' })
    studio.log.write('info', 'repair.retried', { projectId, taskId: 'linked-task' })
    const api = createApi(here, helper(false)).handlers
    client = { call: async (method: string, args: unknown[] = []) => api[method]!(...args) } as unknown as Coordinator
  })

  it('counts journal entries from the paired computer and a linked computer', async () => {
    expect(await callTool(client, 'self_repair', { project: projectId, days: 2 })).toMatchObject({
      project: 'Runtime', total: { repaired: 2 }, days: [{ repaired: 0 }, { repaired: 2 }], missing: [],
    })
  })

  it('returns the same statistics as reading the journal and project data in process', async () => {
    const self = here.nodes.self()
    const task = here.projects.createTask({ projectId, name: 'Finished task', status: 'Done', ownerNode: self.id })
    const review: ReviewRecord = {
      id: 'review', taskId: task.id, projectId, round: 1, agentId: 'reviewer', agentName: 'Reviewer',
      nodeId: self.id, nodeName: self.name, source: 'test', prompt: '', state: 'queued', note: '', createdAt: Date.now(),
    }
    here.projects.createReview(review)
    here.projects.recordReview(review, { state: 'failed', note: 'Review timed out', finishedAt: Date.now() })
    here.log.write('info', 'check.finished', { taskId: task.id, data: { durationMs: 9 } })
    // Let the board publish its queued Done journal entry before taking the snapshot.
    await Promise.resolve()
    const now = Date.now()
    const range = { from: now - 60_000, to: now, projectId, todayFrom: now - 60_000 }
    here.log.flush()
    const expected = new StatsReader(dirs[0]!).facts({
      range, revision: 0, self,
      agents: here.bots.list().map(({ id, name }) => ({ id, name })),
    }, () => ({ projects: here.projects, oplog: here.oplog }))
    const actual = await here.stats.facts(range)
    const figures = ({ readMs, dayMs, coldDayMs, ...facts }: typeof actual) => facts
    expect(figures(actual)).toEqual(figures(expected))
    expect(actual).toMatchObject({
      done: [expect.objectContaining({ taskId: task.id, name: task.name })],
      repairs: [expect.objectContaining({ taskId: 'local-task' })],
      reviews: [expect.objectContaining({ id: review.id, timedOut: true })],
      steps: expect.arrayContaining([expect.objectContaining({ step: 'check.finished', projectId, ms: 9 })]),
    })
  })

  it('shares nearby calls and refreshes changed statistics without reading sources on the main thread', async () => {
    const now = Date.now()
    const range = { from: now - 60_000, to: now, projectId }
    const local = createApi(here, helper(false)).handlers['stats.get']!
    const peer = createApi(here, { ...helper(false), peer: 'node-studio' }).handlers['stats.get']!
    const reads = [
      vi.spyOn(StatsReader.prototype, 'facts'),
      vi.spyOn(here.projects, 'list'),
      vi.spyOn(here.projects, 'board'),
      vi.spyOn(here.projects, 'reviews'),
      vi.spyOn(here.projects, 'task'),
      vi.spyOn(here.oplog, 'history'),
    ]
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const [first, second] = await Promise.all([
        Promise.resolve().then(() => local(range)),
        Promise.resolve().then(() => peer({ ...range })),
      ])
      expect(second).toBe(first)
      expect(first).toMatchObject({ repairs: [expect.objectContaining({ taskId: 'local-task' })] })

      const ts = new Date(now).toISOString()
      appendFileSync(join(dirs[0]!, 'logs', `${ts.slice(0, 10)}.jsonl`), JSON.stringify({
        ts, event: 'repair.retried', projectId, taskId: 'another-task',
      }) + '\n')
      clock.mockReturnValue(now + 4_999)
      expect(await peer(range)).toBe(first)
      clock.mockReturnValue(now + 5_000)
      const updated = await peer(range)
      expect(updated).toMatchObject({ repairs: [
        expect.objectContaining({ taskId: 'local-task' }),
        expect.objectContaining({ taskId: 'another-task' }),
      ] })
      expect(await local({ ...range, from: now })).toMatchObject({ from: now })

      clock.mockReturnValue(now + 10_000)
      expect(await local(range)).toEqual(updated)
      for (const read of reads) expect(read).toHaveBeenCalledTimes(0)
      here.projects.create({ orgId: here.orgs.active(), name: 'Another project' })
      clock.mockReturnValue(now + 15_000)
      expect(await local(range)).toMatchObject({ projects: expect.arrayContaining([expect.objectContaining({ name: 'Another project' })]) })
    } finally {
      clock.mockRestore()
      for (const read of reads) read.mockRestore()
    }
  })

  it.each(['local', 'linked', 'offline'] as const)('reports a %s failure and journals it once', async failure => {
    const local = failure === 'local'
    const reason = failure === 'offline' ? 'That linked computer is offline.' : 'Statistics failed.'
    if (failure === 'offline') vi.mocked(here.nodes.call).mockRejectedValueOnce(new Error(reason))
    else vi.spyOn(local ? here.stats : studio.stats, 'facts').mockImplementationOnce(() => { throw new Error(reason) })

    expect(await callTool(client, 'self_repair', { project: projectId })).toMatchObject({
      total: { repaired: 1 },
      missing: [{ ...(local ? { id: here.nodes.self().id, name: here.nodes.self().name } : { id: 'node-studio', name: 'Studio' }), error: reason }],
    })
    const reads = async (ctx: Context) => (await ctx.log.query({ eventPrefix: 'error.caught' })).entries
      .filter(entry => (entry.data as { code?: string })?.code === 'stats.read')
    expect(await reads(here)).toEqual([expect.objectContaining({ data: expect.objectContaining({ message: reason }) })])
    expect(await reads(studio)).toEqual([])
  })
})

describe('the switch in Settings, Devices', () => {
  let ctx: Context
  let access: RemoteAccess
  let dataDir: string
  let base = ''

  beforeEach(async () => {
    const port = await freePort()
    base = `http://127.0.0.1:${port}`
    dataDir = mkdtempSync(join(tmpdir(), 'perkos-agents-switch-'))
    ctx = await computer(dataDir)
    access = new RemoteAccess(ctx, { dataDir, webRoot: join(dataDir, 'web'), port })
    await access.enable()
  })

  afterEach(async () => {
    await access.stop()
    await ctx.fiber.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const ask = async (token: string, method: string, ...args: unknown[]): Promise<{ result?: unknown; error?: string }> => {
    const ticket = await fetch(`${base}/ticket`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    const socket = new WebSocket(`${base.replace('http', 'ws')}/ws?ticket=${(await ticket.json() as { ticket: string }).ticket}`)
    await new Promise(resolve => socket.once('open', resolve))
    const answer = new Promise<{ result?: unknown; error?: string }>(resolve => socket.on('message', raw => {
      const message = JSON.parse(String(raw)) as { id?: number; result?: unknown; error?: string }
      if (message.id === 1) resolve(message)
    }))
    socket.send(JSON.stringify({ id: 1, method, args }))
    const result = await answer
    socket.close()
    return result
  }

  it('is off by default, lets a coordinating device create agents once on, and goes with the scope', async () => {
    const response = await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: access.pair().pairing?.code, name: 'Helper' }) })
    const { token } = await response.json() as { token: string }
    const device = access.status().devices[0]!
    access.setScope(device.id, 'coordinate')
    expect(device.manageAgents).toBeUndefined()
    expect((await ask(token, 'bots.create', { name: 'B', role: '', runtime: 'codex' })).error).toBe(COORDINATOR_NO_AGENTS)
    // A coordinator cannot turn the switch on for itself: only this computer's window does.
    expect((await ask(token, 'remote.setManageAgents', device.id, true)).error).toBe(NOT_FROM_A_DEVICE)
    expect(access.status().devices[0]).toMatchObject({ scope: 'coordinate' })
    expect(access.status().devices[0]?.manageAgents).toBeUndefined()
    expect((await ask(token, 'bots.create', { name: 'B', role: '', runtime: 'codex' })).error).toBe(COORDINATOR_NO_AGENTS)

    expect(access.setManageAgents(device.id, true).devices[0]).toMatchObject({ scope: 'coordinate', manageAgents: true })
    expect((await ask(token, 'bots.create', { name: 'B', role: '', runtime: 'codex' })).result).toMatchObject({ name: 'B' })
    expect((await ctx.log.query({ eventPrefix: 'agent.' })).entries.reverse()[0]?.by).toBe('coordinator:Helper')

    // Another scope ends it; coordinating again does not bring it back by itself.
    access.setScope(device.id, 'act')
    expect(access.status().devices[0]?.manageAgents).toBeUndefined()
    access.setScope(device.id, 'coordinate')
    expect(access.status().devices[0]?.manageAgents).toBeUndefined()
    access.setScope(device.id, 'view')
    expect(() => access.setManageAgents(device.id, true)).toThrow('Only a device that coordinates')
  })
})
