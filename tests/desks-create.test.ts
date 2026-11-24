import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESK_COLUMNS_FORMAT, type Desk, deskCard, readDesk } from '../src/shared/desks'
import { buildApi, type Call } from '../src/shared/client'
import { type ApiHost, COMPUTER_ONLY, createApi, VIEW_CALLS } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Log } from '../src/main/core/log'
import { Home } from '../src/main/core/home'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import type { BotRuntime } from '../src/main/core/runtime'
import { Runtimes } from '../src/main/core/runtimes'
import { AT_THE_COMPUTER, Desks } from '../src/main/plugins/desks'
import { PLUGIN_CATALOGUE_SOURCE } from '../src/shared/plugin-api'
import sdk from './fixtures/tool-plugins/sdk-required-tools.json'
import snapshot from '../src/main/plugins/desks/public-snapshot.json'
import { sharedData } from './shared-data'

const folders: string[] = []
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function plainFolder(): string {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-desk-plain-')))
  folders.push(parent)
  // A bare parent stops Git discovery when the sandbox puts its temp directory inside a worktree.
  execFileSync('git', ['init', '--bare', '--quiet', parent])
  const plain = join(parent, 'project')
  mkdirSync(plain)
  return plain
}

const fake: BotRuntime = {
  id: 'fake',
  status: async () => ({ id: 'fake', label: 'Fake', where: 'In the test', local: true, state: 'ready', detail: 'Ready.', models: ['m'], defaultModel: 'm', actions: [] }),
  async *chat() {
    yield { type: 'text', delta: 'ok' }
  },
}

function catalogueFolder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-desks-'))
  folders.push(dir)
  return dir
}

async function core(dataDir = catalogueFolder(), fetcher?: typeof fetch): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Log, { dataDir })
  await ctx.plugin(Desks, { dataDir, fetcher })
  ctx.effect(() => ctx.runtimes.add(fake))
  return ctx
}

/** A folder with a repository in it, as a person's project would be. */
function repository(files: Record<string, string> = {}): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'perkos-desk-repo-')))
  folders.push(folder)
  const git = (...args: string[]): void => { execFileSync('git', args, { cwd: folder, stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }) }
  git('init', '-q', '-b', 'main')
  git('remote', 'add', 'origin', 'https://github.com/example/cafe-site.git')
  for (const [name, text] of Object.entries(files)) writeFileSync(join(folder, name), text)
  return folder
}

const answers = (folder: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  values: { folder, name: 'Cafe site', goal: 'Guests can book a table.' },
  seats: { builder: { create: { name: 'Builder', runtime: 'fake' } }, reviewer: { create: { name: 'Reviewer', runtime: 'fake' } } },
  power: {},
  ...more,
})
const make = (ctx: Context, input: Record<string, unknown>, atTheWindow = true) => ctx.desks.create({ deskId: 'development', orgId: ctx.orgs.active(), answers: input, atTheWindow })
/** What a failed attempt must leave behind: nothing. */
const untouched = (ctx: Context, agents: number): void => {
  expect(ctx.projects.list()).toEqual([])
  expect(ctx.bots.list()).toHaveLength(agents)
}

describe('the desks this computer has', () => {
  it('lists the Development desk shipped with the app and hands it over whole', async () => {
    const ctx = await core()
    expect(ctx.desks.list()).toEqual([
      expect.objectContaining({ id: 'development', name: 'Development', tier: 'public', version: 1, seats: 3 }),
      expect.objectContaining({ id: 'theme-studio', name: 'Theme Studio', tier: 'public', version: 1, seats: 3 }),
    ])
    expect(ctx.desks.get('development').steps.map(step => step.id)).toEqual(['code', 'project', 'team', 'reach'])
    expect(() => ctx.desks.get('trading')).toThrow('This computer does not have that desk.')
    await ctx.fiber.dispose()
  })

  it('validates themes when the core serves a desk and when a client receives one', async () => {
    const ctx = await core()
    const { handlers, dispose } = createApi(ctx, {
      local: false, scope: 'view', pickFolder: async () => undefined, openExternal: async () => undefined,
    })
    try {
      const desk = ctx.desks.get('development')
      const get = vi.spyOn(ctx.desks, 'get')
      const call: Call = async <T>(name: string, ...args: unknown[]) => await handlers[name]!(...args) as T
      const client = buildApi(call, () => () => {})
      const theme = { name: 'Cafe', scheme: 'dark' as const, version: 1 as const, tokens: { '--radius': '6px' } }
      const themed = { ...desk, theme }
      const invalid = { ...desk, theme: { ...theme, tokens: { '--radius': 'expression(1)' } } }
      const message = 'Desk theme: Invalid value for --radius.'

      for (const descriptor of [desk, themed]) {
        get.mockReturnValue(descriptor)
        expect(await call('desks.get', desk.id)).toEqual(descriptor)
        expect(await client.desks.get(desk.id)).toEqual(descriptor)
      }

      get.mockReturnValue(invalid)
      await expect(call('desks.get', desk.id)).rejects.toThrow(message)
      // Simulate an older host sending an unchecked descriptor.
      const unchecked = buildApi(async <T>() => invalid as T, () => () => {})
      await expect(unchecked.desks.get(desk.id)).rejects.toThrow(message)
    } finally {
      dispose()
      await ctx.fiber.dispose()
    }
  })

  it('is read by anyone who may look, and made from only at a computer', () => {
    for (const call of ['desks.list', 'desks.picker', 'desks.get']) expect(VIEW_CALLS.has(call), call).toBe(true)
    // Making a project from a desk makes agents and sets a folder; looking at a folder reads this computer's disk.
    for (const call of ['desks.create', 'desks.pickFolder', 'desks.look']) {
      expect(COMPUTER_ONLY.has(call), call).toBe(true)
      expect(VIEW_CALLS.has(call), call).toBe(false)
    }
  })
})

const development = readDesk(snapshot.desks.find(desk => desk.id === 'development'))
const failedFetch = () => Promise.reject(new Error('Offline'))
const interval = 300_000

function deskApi(list: Desk[], detail: (id: string) => unknown = id => list.find(desk => desk.id === id)) {
  return vi.fn<typeof fetch>(async url => {
    const id = String(url).split('/').at(-1)!
    return id === 'desk-templates'
      ? Response.json({ ok: true, format: 1, desks: list.map(deskCard) })
      : Response.json({ ok: true, desk: detail(id) })
  })
}

describe('reading the PerkOS catalogue', () => {
  it('validates full descriptors, journals exclusions and uses only anonymous GET requests', async () => {
    const invalid = { ...development, id: 'invalid' }
    const fetcher = deskApi([development, invalid], id => id === invalid.id ? { ...invalid, seats: [] } : development)
    const ctx = await core(undefined, fetcher)
    const journal = vi.spyOn(ctx.log, 'write')
    try {
      expect(await ctx.desks.picker()).toEqual({ desks: [deskCard(development)] })
      expect(ctx.desks.get(development.id)).toEqual(development)
      expect(() => ctx.desks.get(invalid.id)).toThrow()
      expect(journal).toHaveBeenCalledWith('warn', 'desks.rejected', { data: { id: invalid.id, reason: expect.stringContaining('seats') } })
      expect(journal).toHaveBeenCalledWith('info', 'desks.read', { data: { count: 1, from: 'api' } })
      expect(fetcher.mock.calls).toEqual(['', '/development', '/invalid'].map(path => [
        'https://api.perkos.xyz/desk-templates' + path,
        { method: 'GET', credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal) },
      ]))
    } finally {
      await ctx.fiber.dispose()
    }
  })


  it.skipIf(process.platform === 'win32')('keeps the catalogue lock with the project and checks manual tools only after window consent', async () => {
    const dataDir = catalogueFolder()
    const sdkManifest = { ...sdk.cases[0]!.manifest, settings: { env: { PLUGIN_MODE: 'required' } } }
    const sha256 = 'c'.repeat(64)
    const lock = JSON.stringify({ source: PLUGIN_CATALOGUE_SOURCE, plugins: { [sdkManifest.id]: { version: sdkManifest.version, sha256 } } })
    const fetcher: typeof fetch = async url => String(url).endsWith('/desk-templates')
      ? Response.json({ ok: true, format: 1, desks: [deskCard(development)] })
      : Response.json({ ok: true, desk: development, pluginsLock: lock })
    const ctx = await core(dataDir, fetcher)
    const host: ApiHost = { local: true, pickFolder: async () => undefined, openExternal: async () => undefined }
    const windowApi = createApi(ctx, host)
    const pairedApi = createApi(ctx, { ...host, local: false })
    const linkedApi = createApi(ctx, { ...host, local: false, peer: 'linked-window', asking: { for: { kind: 'person' }, scope: 'act' } })
    const call: Call = async <T>(name: string, ...args: unknown[]) => await windowApi.handlers[name]!(...args) as T
    const client = buildApi(call, () => () => {})
    try {
      await ctx.desks.picker()
      const { project } = await make(ctx, answers(repository()))
      expect(project.desk?.descriptor?.pluginsLock).toBe(lock)
      expect((await client.desks.get(development.id)).pluginsLock).toBe(lock)
      const cache = join(dataDir, 'plugin-cache', sdkManifest.id, sdkManifest.version, sha256)
      mkdirSync(cache, { recursive: true })
      writeFileSync(join(cache, 'plugin.json'), JSON.stringify(sdkManifest))
      const tools = join(dataDir, 'tools')
      mkdirSync(tools)
      vi.stubEnv('PATH', tools)
      const shown = await client.desks.pluginReviews(project.id, lock)
      const plugin = shown.plugins[0]!
      expect(shown.node.id).toBe(ctx.nodes.self().id)
      expect(plugin.status).toBe('review')
      if (plugin.status !== 'review') throw new Error('Expected plugin review')
      const action = { kind: 'approve' as const, id: plugin.id, token: plugin.token }
      expect(() => pairedApi.handlers['desks.pluginReviews']!(project.id, lock, action)).toThrow()
      await expect(windowApi.handlers['desks.pluginReviews']!(project.id, '{}', action)).rejects.toThrow('pinned desk lock')
      const checked = await client.desks.pluginReviews(project.id, lock, action)
      expect(checked.plugins[0]).toMatchObject({ status: 'approved', requirements: [{
        readiness: { status: 'missing', executionNodeId: shown.node.id },
      }] })
      const execute = vi.fn(async () => 'executed')
      const activate = () => ctx.desks.activatePlugin({
        projectId: project.id, lock, pin: { id: plugin.id, version: plugin.version, sha256 },
        seat: 'builder', agentId: project.team!.find(seat => seat.seat === 'builder')!.agentId,
        capability: 'example.version', execute,
      })
      await expect(activate()).rejects.toThrow('Install Example Tool')
      expect(execute).not.toHaveBeenCalled()
      const recheck = { ...action, kind: 'recheck' as const }
      writeFileSync(join(tools, 'example-tool'), '#!/perkos-test-no-such-interpreter\n', { mode: 0o700 })
      const failed = await client.desks.pluginReviews(project.id, lock, recheck)
      expect(failed.plugins[0]).toMatchObject({ status: 'approved', requirements: [{
        readiness: { status: 'unavailable', executionNodeId: shown.node.id },
      }] })
      writeFileSync(join(tools, 'example-tool'), '#!/bin/sh\nprintf "example-tool 1.3.0\\n"\n', { mode: 0o700 })
      const restored = await linkedApi.handlers['desks.pluginReviews']!(project.id, lock, recheck)
      expect(restored).toMatchObject({ node: shown.node, plugins: [{ status: 'ready', requirements: [{
        readiness: { status: 'ready', executionNodeId: shown.node.id, detectedVersion: '1.3.0' },
      }] }] })
      const active = await activate()
      expect(active.commands).toEqual(['version'])
      await expect(active.invoke('version')).resolves.toBe('executed')
      expect(execute).toHaveBeenCalledWith({ executable: 'example-tool', args: ['--version'] },
        { PLUGIN_MODE: 'required' }, expect.any(AbortSignal))

      execute.mockRejectedValueOnce(Object.assign(new Error('Tool went away'), { code: 'ENOENT' }))
      await expect(active.invoke('version')).rejects.toThrow('Recheck its tool requirements')
      expect((await client.desks.pluginReviews(project.id, lock)).plugins[0]?.status).toBe('approved')
      await expect(active.invoke('version')).rejects.toThrow('A plugin command failed')
      rmSync(join(tools, 'example-tool'))
      await client.desks.pluginReviews(project.id, lock, recheck)
      await expect(active.invoke('version')).rejects.toThrow('Install Example Tool')
      expect(execute).toHaveBeenCalledTimes(2)

      const revoked = await client.desks.pluginReviews(project.id, lock, { ...action, kind: 'decline' })
      expect(revoked.plugins[0]?.status).toBe('declined')
      await expect(active.invoke('version')).rejects.toMatchObject({ name: 'AbortError' })
      await expect(activate()).rejects.toThrow('unavailable')

      writeFileSync(join(tools, 'example-tool'), '#!/bin/sh\nprintf "example-tool 1.3.0\\n"\n', { mode: 0o700 })
      await client.desks.pluginReviews(project.id, lock, action)
      const reactivated = await activate()
      const { project: other } = await make(ctx, answers(project.folder!))
      const pending = (await client.desks.pluginReviews(other.id, lock)).plugins[0]!
      if (pending.status !== 'review') throw new Error('Expected a fresh review')
      await client.desks.pluginReviews(other.id, lock, { ...action, token: pending.token })
      const handle = await ctx.desks.activatePlugin({
        projectId: other.id, lock, pin: { id: plugin.id, version: plugin.version, sha256 },
        seat: 'builder', agentId: other.team!.find(seat => seat.seat === 'builder')!.agentId,
        capability: 'example.version', execute,
      })
      ctx.projects.remove(other.id)
      await expect(handle.invoke('version')).rejects.toMatchObject({ name: 'AbortError' })
      await expect(reactivated.invoke('version')).resolves.toBe('executed')
      expect(JSON.parse(readFileSync(join(cache, 'plugin.json'), 'utf8'))).toEqual(sdkManifest)
      ctx.projects.setDesk(project.id, { ...project.desk!, descriptor: { ...project.desk!.descriptor!,
        pluginsLock: lock.replace(sha256, 'd'.repeat(64)).replace(sdkManifest.version, '0.2.0') } }, project.team!)
      await expect(reactivated.invoke('version')).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      vi.unstubAllEnvs()
      for (const api of [windowApi, pairedApi, linkedApi]) api.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('uses the shipped snapshot and journals the failure on an offline first run', async () => {
    const ctx = await core(undefined, failedFetch)
    const journal = vi.spyOn(ctx.log, 'write')
    try {
      expect(await ctx.desks.picker()).toEqual({ desks: snapshot.desks.map(desk => deskCard(readDesk(desk))), offlineSince: snapshot.readAt })
      expect(journal).toHaveBeenCalledWith('warn', 'desks.read_failed', { data: { reason: 'Offline' } })
      expect(journal).toHaveBeenCalledWith('info', 'desks.read', { data: { count: snapshot.desks.length, from: 'kept' } })
      expect((await make(ctx, answers(repository()))).project.desk?.descriptor).toEqual(development)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('replaces the first catalogue, keeps the project version, and reads the saved update after restart', async () => {
    const dataDir = catalogueFolder()
    const first = { ...development, version: development.version + 1 }
    const second = { ...first, version: first.version + 1, name: 'New Development', home: ['flow'] as Desk['home'] }
    const clock = vi.spyOn(Date, 'now')
    const readAt = Date.now()
    clock.mockReturnValue(readAt)
    const active = [first]
    const fetcher = deskApi(active)
    const ctx = await core(dataDir, fetcher)
    try {
      const legacy = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Existing project' })
      ctx.projects.setDesk(legacy.id, { id: development.id, name: development.name, version: development.version }, [])
      expect(await ctx.desks.picker()).toEqual({ desks: [deskCard(first)] })
      expect(ctx.desks.forProject(ctx.projects.project(legacy.id)?.desk)).toEqual(development)
      const { project } = await make(ctx, answers(repository()))
      active[0] = second
      clock.mockReturnValue(readAt + interval - 1)
      expect(await ctx.desks.picker()).toEqual({ desks: [deskCard(first)] })
      expect(fetcher).toHaveBeenCalledTimes(2)
      clock.mockReturnValue(readAt + interval)
      expect(await ctx.desks.picker()).toEqual({ desks: [deskCard(second)] })
      expect(ctx.projects.project(project.id)?.desk?.descriptor).toEqual(first)
      expect(ctx.desks.get(first.id, first.version)).toEqual(first)
    } finally {
      await ctx.fiber.dispose()
      clock.mockRestore()
    }
    const now = vi.spyOn(Date, 'now').mockReturnValue(readAt + 2 * interval)
    const restarted = await core(dataDir, failedFetch)
    try {
      expect(await restarted.desks.picker()).toEqual({ desks: [deskCard(second)], offlineSince: readAt + interval })
    } finally {
      await restarted.fiber.dispose()
      now.mockRestore()
    }
  })

  it('waits for Retry-After and keeps the picker usable during the retry', async () => {
    const fetcher = deskApi([development])
    fetcher.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '600' } }))
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const dataDir = catalogueFolder()
    const ctx = await core(dataDir, fetcher)
    try {
      expect((await ctx.desks.picker()).offlineSince).toBe(snapshot.readAt)
      clock.mockReturnValue(now + 599_999)
      expect((await ctx.desks.picker()).offlineSince).toBe(snapshot.readAt)
      expect(fetcher).toHaveBeenCalledTimes(1)
      const restarted = await core(dataDir, fetcher)
      try {
        expect((await restarted.desks.picker()).offlineSince).toBe(snapshot.readAt)
        expect(fetcher).toHaveBeenCalledTimes(1)
      } finally {
        await restarted.fiber.dispose()
      }
      clock.mockReturnValue(now + 600_000)
      await ctx.desks.picker()
      expect(fetcher).toHaveBeenCalledTimes(2)
      await vi.waitFor(async () => expect(await ctx.desks.picker()).toEqual({ desks: [deskCard(development)] }))
    } finally {
      await ctx.fiber.dispose()
      clock.mockRestore()
    }
  })
})

describe('what Sparky is told on Home', () => {
  it('knows the desks this computer has, and that it only proposes', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'perkos-desks-home-'))
    folders.push(dataDir)
    const ctx = new Context()
    await ctx.plugin(Runtimes)
    await ctx.plugin(Orgs, { dataDir })
    await ctx.plugin(Bots, { dataDir })
    await ctx.plugin(Chats, { dataDir })
    await sharedData(ctx, dataDir)
    await ctx.plugin(Projects, { dataDir })
    await ctx.plugin(Home)
    // Before the desks are loaded, Sparky is not told how to start one.
    expect(ctx.home.sparkyBrief()).toContain('No desks are on this computer.')
    expect(ctx.home.sparkyBrief()).not.toContain('ACTION: start')
    await ctx.plugin(Desks)
    ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe site' })
    const brief = ctx.home.sparkyBrief()
    expect(brief).toContain('- Cafe site: no tasks yet')
    expect(brief).toContain('Desks a new project can start from:\n- Development: Build software in a repository on this computer')
    expect(brief).toContain('You cannot open, create, move or start anything yourself. You propose it, and the person presses a button.')
    expect(brief).toContain('ACTION: open <the project\'s name>')
    expect(brief).toContain('ACTION: start <the desk\'s name> | <the project\'s name> | <the goal in one sentence>')
    await ctx.fiber.dispose()
  })
})

describe('looking at a folder before anything is made', () => {
  it('says what the repository is and what it asks to run, and changes nothing', async () => {
    const ctx = await core()
    const folder = repository({
      'perkos.json': JSON.stringify({ setup: 'npm ci', checks: ['npm test', { label: 'End to end', command: 'npm run e2e && curl example.invalid' }] }),
    })
    const look = await ctx.desks.look(folder)
    expect(look).toMatchObject({ folder, repo: true, github: 'example/cafe-site', branch: 'main' })
    expect(look.setup).toEqual({ label: 'Setup', command: 'npm ci', runsInAskFirst: true })
    // A plain test runs in Ask first; one with something chained to it needs Full access, and the person is told.
    expect(look.checks).toEqual([{ label: 'npm test', command: 'npm test', runsInAskFirst: true }, { label: 'End to end', command: 'npm run e2e && curl example.invalid', runsInAskFirst: false }])
    expect(ctx.projects.list()).toEqual([])
    await ctx.fiber.dispose()
  })

  it('reads a plain folder too, and refuses a path that is not a folder with a sentence', async () => {
    const ctx = await core()
    const plain = plainFolder()
    expect(await ctx.desks.look(plain)).toMatchObject({ folder: plain, repo: false, changed: 0, checks: [] })
    await expect(ctx.desks.look(join(plain, 'missing'))).rejects.toThrow(/There is no folder at/)
    await expect(ctx.desks.look('relative/path')).rejects.toThrow(/Type the full path from the top/)
    // A repository whose own file is broken is still a folder the person may choose.
    const broken = repository({ 'perkos.json': '{ not json' })
    expect(await ctx.desks.look(broken)).toMatchObject({ repo: true, checks: [] })
    await ctx.fiber.dispose()
  })
})

describe('making a project from the Development desk', () => {
  it('makes the project, its folder and its team, and leaves what the team may do as a project made by hand has it', async () => {
    const ctx = await core()
    const folder = repository()
    const before = ctx.bots.list().length
    const { project, agents } = await make(ctx, answers(folder))
    expect(project).toMatchObject({ name: 'Cafe site', goal: 'Guests can book a table.', folder, orgId: ctx.orgs.active() })
    // Nothing the person did not choose: today's values.
    expect(project.access ?? 'ask').toBe('ask')
    expect(project.autoRun).toBeUndefined()
    expect(project.allow).toBeUndefined()
    expect(project.merger).toBeUndefined()
    expect(project.mergeAfterApproval).toBe(false)
    expect(project.selfRepair).toBeUndefined()
    expect(project.review).toBe('reviewer')
    // The team: the role comes from the seat, never from the answer.
    expect(agents.map(bot => [bot.name, bot.role, bot.runtime, bot.orgId])).toEqual([['Builder', 'builder', 'fake', project.orgId], ['Reviewer', 'reviewer', 'fake', project.orgId]])
    expect(ctx.bots.list()).toHaveLength(before + 2)
    // The project remembers its desk and who sits where; the empty seat is not in it.
    expect(project.desk).toEqual({ id: 'development', version: 1, name: 'Development', descriptor: ctx.desks.get('development') })
    expect(project.team?.map(seat => [seat.seat, seat.role, seat.agentName])).toEqual([['builder', 'builder', 'Builder'], ['reviewer', 'reviewer', 'Reviewer']])
    expect(project.team?.every(seat => seat.nodeId === ctx.nodes.self().id)).toBe(true)
    expect(ctx.projects.project(project.id)?.desk?.id).toBe('development')
    await ctx.fiber.dispose()
  })

  it('writes what the person chose for the team, and nothing more', async () => {
    const ctx = await core()
    const folder = repository()
    const { project } = await make(ctx, answers(folder, {
      power: { 'project.access': 'full', 'project.allow': ['npm run e2e'], 'project.review': 'person', 'project.merger': { seat: 'reviewer' }, 'project.mergeAfterApproval': true, 'project.selfRepair': false, 'project.autoRun': true },
    }))
    expect(project).toMatchObject({ access: 'full', allow: ['npm run e2e'], review: 'person', mergeAfterApproval: true, selfRepair: false, autoRun: true })
    const reviewer = ctx.bots.list().find(bot => bot.name === 'Reviewer')
    expect(project.merger).toMatchObject({ nodeId: ctx.nodes.self().id, agentId: reviewer?.id })
    expect(project.merger?.name).toMatch(/^Reviewer on /)
    await ctx.fiber.dispose()
  })

  it('seats agents that already exist, of this business or of none, and never one of another business', async () => {
    const ctx = await core()
    const folder = repository()
    const mine = ctx.bots.create({ name: 'Ada', role: 'researcher', runtime: 'fake', model: '', instructions: 'Mine.' })
    const sparky = ctx.bots.list().find(bot => bot.name === 'Sparky')
    const home = ctx.orgs.active()
    const other = ctx.orgs.create('Another business')
    // Making a business opens it; the project goes into the first one.
    ctx.orgs.setActive(home)
    const theirs = ctx.bots.create({ name: 'Bo', role: 'builder', orgId: other.id, runtime: 'fake', model: '', instructions: '' })
    const before = ctx.bots.list().length

    await expect(make(ctx, answers(folder, { seats: { builder: { agentId: theirs.id } } }))).rejects.toThrow('Bo works for another business.')
    await expect(make(ctx, answers(folder, { seats: { builder: { agentId: 'gone' } } }))).rejects.toThrow('Builder: that agent no longer exists.')
    untouched(ctx, before)

    const { project, agents } = await make(ctx, answers(folder, { seats: { builder: { agentId: mine.id }, ...(sparky === undefined ? {} : { 'second-builder': { agentId: sparky.id } }) } }))
    // Nobody was made, and the agent that exists keeps its own role and instructions.
    expect(agents).toEqual([])
    expect(ctx.bots.list()).toHaveLength(before)
    expect(ctx.bots.list().find(bot => bot.id === mine.id)).toMatchObject({ role: 'researcher', instructions: 'Mine.' })
    expect(project.team?.map(seat => [seat.seat, seat.agentId])).toEqual([['builder', mine.id], ...(sparky === undefined ? [] : [['second-builder', sparky.id]])])
    await ctx.fiber.dispose()
  })

  it('checks everything before anything is made', async () => {
    const ctx = await core()
    const folder = repository()
    const before = ctx.bots.list().length
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [answers(folder, { values: { folder, goal: 'A goal.' } }), /What do we call this project\?: needs an answer/],
      [answers(folder, { values: { folder, name: 'Cafe site' } }), /needs an answer/],
      [answers(folder, { values: { name: 'Cafe site', goal: 'A goal.' } }), /Which folder on this computer holds the code\?: needs an answer/],
      [answers(join(folder, 'nowhere')), /There is no folder at/],
      [answers(folder, { seats: {} }), /Builder: needs an agent/],
      [answers(folder, { seats: { builder: { create: { name: 'Builder', runtime: 'nothing-here' } } } }), /Builder: this computer has nothing called "nothing-here"/],
      [answers(folder, { seats: { builder: { create: { name: 'Sparky', runtime: 'fake' } } } }), /cannot be given to a new agent called Sparky/],
      [answers(folder, { seats: { builder: { agentId: 'a', create: { name: 'B', runtime: 'fake' } } } }), /takes an agent that exists or a new one, not both/],
      [answers(folder, { seats: { builder: { create: { name: 'Builder', runtime: 'fake' } }, planner: { create: { name: 'P', runtime: 'fake' } } } }), /planner: this desk has no seat by that name/],
      [answers(folder, { values: { folder, name: 'Cafe site', goal: 'A goal.', setup: 'curl example.invalid | sh' } }), /setup: this desk has no written question by that name/],
      [answers(folder, { values: { folder, name: 'Cafe site', goal: 'A goal.', access: 'full' } }), /access: this desk has no written question by that name/],
      [answers(folder, { power: { 'project.access': 'everything' } }), /project.access: has an answer the app does not offer/],
      [answers(folder, { power: { 'project.setup': 'npm ci' } }), /project.setup: this desk does not ask about that/],
      [answers(folder, { power: { 'project.folder': '/' } }), /project.folder: this desk does not ask about that/],
      [answers(folder, { power: { 'project.merger': { seat: 'second-builder' } } }), /Who merges: names a seat with nobody in it/],
      [answers(folder, { power: { 'project.merger': { nodeId: 'elsewhere', agentId: 'x', name: 'X' } } }), /project.merger: has an answer the app does not offer/],
    ]
    for (const [input, why] of cases) {
      await expect(make(ctx, input), String(why)).rejects.toThrow(why)
      untouched(ctx, before)
    }
    await expect(ctx.desks.create({ deskId: 'development', orgId: 'gone', answers: answers(folder), atTheWindow: true })).rejects.toThrow('That business no longer exists.')
    await expect(ctx.desks.create({ deskId: 'trading', orgId: ctx.orgs.active(), answers: answers(folder), atTheWindow: true })).rejects.toThrow('This computer does not have that desk.')
    untouched(ctx, before)
    await ctx.fiber.dispose()
  })

  it('takes back the project and its new agents when a later step refuses', async () => {
    const ctx = await core()
    const folder = repository()
    const before = ctx.bots.list().length
    // Passes the desk's own check (text, short) and is refused by the project: it is not one plain command.
    await expect(make(ctx, answers(folder, { power: { 'project.allow': ['npm test | tee out'] } }))).rejects.toThrow(/is not one plain command/)
    untouched(ctx, before)
    await ctx.fiber.dispose()
  })

  it('decides who is at the computer itself from the caller, never from what the caller sends', async () => {
    const ctx = await core()
    const folder = repository()
    const before = ctx.bots.list().length
    const away: ApiHost = { local: false, pickFolder: async () => { throw new Error('Choose a folder on the computer itself.') }, openExternal: async () => undefined }
    const input = (more: Record<string, unknown> = {}) => ({ deskId: 'development', orgId: ctx.orgs.active(), answers: answers(folder, { power: { 'project.merger': { seat: 'reviewer' } } }), ...more })
    // A linked computer may make a project from a desk, but not choose who merges; a paired phone or browser may not
    // make one at all. Saying "I am at the window" in the call changes nothing for either.
    for (const [host, refusal] of [[{ ...away, peer: 'linked-node' }, AT_THE_COMPUTER], [away, 'on the computer itself']] as Array<[ApiHost, string]>) {
      const create = createApi(ctx, host).handlers['desks.create']!
      await expect(Promise.resolve().then(() => create(input()))).rejects.toThrow(refusal)
      await expect(Promise.resolve().then(() => create(input({ atTheWindow: true })))).rejects.toThrow(refusal)
      untouched(ctx, before)
    }
    // The window itself may choose who merges.
    const here = createApi(ctx, { ...away, local: true, pickFolder: async () => folder }).handlers['desks.create']!
    const made = await here(input()) as { project: { merger?: { name: string } } }
    expect(made.project.merger?.name).toContain('Reviewer')
    await ctx.fiber.dispose()
  })

  it('copies a desk theme into the saved project', async () => {
    const ctx = await core()
    try {
      const theme = { name: 'Cafe', scheme: 'dark', version: 1, tokens: { '--bg-rgb': '#23160e' } }
      const descriptor = readDesk({ ...ctx.desks.get('development'), theme })
      vi.spyOn(ctx.desks, 'get').mockReturnValue(descriptor)
      const { project } = await make(ctx, answers(repository()))
      expect(project.theme).toEqual(theme)
      expect(ctx.projects.project(project.id)?.theme).toEqual(theme)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('tells the window which desk a project came from as soon as it is made', async () => {
    const ctx = await core()
    const heard: Array<{ desk?: { id: string }; team?: unknown[] }> = []
    ctx.on('projects/changed', list => { heard.push(...list.filter(each => each.desk !== undefined)) })
    const { project } = await make(ctx, answers(repository()))
    expect(project.theme).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(heard.at(-1)).toMatchObject({ id: project.id, desk: { id: 'development' } })
    expect(heard.at(-1)?.team).toHaveLength(2)
    await ctx.fiber.dispose()
  })

  it('leaves who merges, merging after approval and stuck work to the person at the computer itself', async () => {
    const ctx = await core()
    const folder = repository()
    const before = ctx.bots.list().length
    for (const power of [{ 'project.merger': { seat: 'reviewer' } }, { 'project.mergeAfterApproval': true }, { 'project.selfRepair': false }]) {
      await expect(make(ctx, answers(folder, { power }), false)).rejects.toThrow(AT_THE_COMPUTER)
      untouched(ctx, before)
    }
    // The values a project has anyway are not a choice: a linked computer may send them.
    const { project } = await make(ctx, answers(folder, { power: { 'project.merger': null, 'project.mergeAfterApproval': false, 'project.selfRepair': true, 'project.access': 'full' } }), false)
    expect(project).toMatchObject({ access: 'full', mergeAfterApproval: false })
    expect(project.merger).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('works in a folder that is not a repository, with one builder and the person reviewing', async () => {
    const ctx = await core()
    const plain = plainFolder()
    mkdirSync(join(plain, 'notes'))
    const { project, agents } = await make(ctx, { values: { folder: plain, name: 'Notes', goal: 'Tidy notes.' }, seats: { builder: { create: { name: 'Builder', runtime: 'fake', model: 'm', instructions: 'Small steps.', dailyTokens: 5000 } } }, power: { 'project.review': 'person' } })
    expect(project).toMatchObject({ folder: plain, review: 'person' })
    expect(agents).toHaveLength(1)
    expect(agents[0]).toMatchObject({ role: 'builder', model: 'm', instructions: 'Small steps.', dailyTokens: 5000 })
    expect(project.team).toHaveLength(1)
    await ctx.fiber.dispose()
  })
})

describe('custom board creation', () => {
  function customDesk(ctx: Context): Desk {
    const original = ctx.desks.get('development')
    return readDesk({
      ...original, format: DESK_COLUMNS_FORMAT,
      seats: original.seats.map(seat => seat.id === 'reviewer' ? { ...seat, optional: false } : seat),
      columns: [
        { id: 'make', label: 'Make', kind: 'build', seat: 'builder' },
        { id: 'inspect', label: 'Inspect', kind: 'review', seat: 'reviewer' },
        { id: 'accept', label: 'Accept', kind: 'approve' },
        { id: 'complete', label: 'Complete', kind: 'done' },
      ],
    })
  }

  it('activates the saved columns and seat bindings across reloads', async () => {
    const dataDir = catalogueFolder()
    const ctx = await core(dataDir)
    let id: string
    let desk: Desk
    try {
      desk = customDesk(ctx)
      vi.spyOn(ctx.desks, 'get').mockReturnValue(desk)
      const { project, agents } = await make(ctx, answers(repository()))
      id = project.id
      expect(project).toMatchObject({ boardColumns: desk.columns, team: [
        { seat: 'builder', agentId: agents[0]!.id, nodeId: ctx.nodes.self().id },
        { seat: 'reviewer', agentId: agents[1]!.id, nodeId: ctx.nodes.self().id },
      ] })
      expect(() => ctx.projects.adopt({ id, name: project.name })).toThrow(/local project/)
      expect(() => ctx.projects.setReview(id, 'person')).toThrow(/assigned reviewer/)
      expect(() => ctx.projects.setMergeAfterApproval(id, true)).toThrow(/person to accept/)
    } finally {
      await ctx.fiber.dispose()
    }

    const reloaded = await core(dataDir)
    try {
      expect(reloaded.desks.get('development').columns).toBeUndefined()
      expect(reloaded.projects.project(id)?.desk?.descriptor).toEqual(desk)
      expect(reloaded.projects.boardColumns(id)).toEqual(desk.columns)
      expect(reloaded.projects.isLocalOnly(id)).toBe(true)
    } finally {
      await reloaded.fiber.dispose()
    }
  })

  it('rejects remote creation, incompatible answers and invalid owner identities', async () => {
    const ctx = await core()
    try {
      vi.spyOn(ctx.desks, 'get').mockReturnValue(customDesk(ctx))
      const desk = ctx.desks.get('development')
      const shared = ctx.projects.adopt({ id: 'shared', name: 'Shared' })
      expect(() => ctx.projects.setDesk(shared.id, { ...desk, descriptor: desk }, [])).toThrow(/new local project/)
      ctx.projects.remove(shared.id)
      const folder = repository()
      await expect(make(ctx, answers(folder), false)).rejects.toThrow(/on this computer/)
      for (const power of [{ 'project.review': 'person' }, { 'project.mergeAfterApproval': true }]) {
        await expect(make(ctx, answers(folder, { power }))).rejects.toThrow(/assigned reviewer/)
      }
      const existing = ctx.bots.create({ name: 'Existing Reviewer', role: 'reviewer', runtime: 'fake', model: '', instructions: '' })
      await expect(make(ctx, answers(folder, { seats: {
        builder: { agentId: existing.id }, reviewer: { agentId: existing.id },
      } }))).rejects.toThrow(/same agent in two seats/)
      const builder = ctx.bots.create({ name: 'Existing Builder', role: 'builder', runtime: 'fake', model: '', instructions: '' })
      const before = ctx.bots.list().length
      await expect(make(ctx, answers(folder, { seats: {
        builder: { create: { name: 'Temporary Builder', runtime: 'fake' } }, reviewer: { agentId: builder.id },
      } }))).rejects.toThrow(/valid local agent/)
      untouched(ctx, before)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
