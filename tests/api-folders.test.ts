import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApi } from '../src/shared/client'
import { type ApiHost, COMPUTER_ONLY, createApi, type Handler, NOT_FOR_AN_AGENT, NOT_FROM_A_DEVICE, VIEW_CALLS, VIEW_ONLY, WINDOW_ONLY } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { Home } from '../src/main/core/home'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import * as projectEnv from '../src/main/core/project-env'
import { sharedData } from './shared-data'
import { Runtimes } from '../src/main/core/runtimes'
import { Terminals } from '../src/main/core/terminals'
import { Work } from '../src/main/core/work'
import { linkCall } from '../src/main/link-permission'
import type { LinkPermission, ProjectFolderPreview } from '../src/shared/contract'

let dataDir: string
let site: string
let ctx: Context
const fixtureGit = promisify(execFile)

/** Another device: no folder picker, as `remote.ts` builds it. */
const device: ApiHost = {
  local: false,
  pickFolder: async () => {
    throw new Error('Choose a folder on the computer itself.')
  },
  openExternal: async () => undefined,
}

/** A linked computer: no folder picker either, but it is a computer. */
const linkedComputer: ApiHost = { ...device, peer: 'linked-node' }

/** The computer's own window, with a picker that returns the given folder. */
const windowHost = (picked: string): ApiHost => ({ local: true, pickFolder: async () => picked, openExternal: async () => undefined })

/** Call a handler by name, awaiting what it returns. */
async function call(handlers: Record<string, Handler>, name: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers[name]
  if (handler === undefined) throw new Error(`No handler ${name}`)
  return await handler(...args)
}

async function openProjectStore() {
  ctx = new Context()
  await ctx.plugin(Runtimes)
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Terminals)
}

beforeEach(async () => {
  // Avoid restoring the host's macOS terminal session in the login shell.
  vi.stubEnv('SHELL', '/bin/sh')
  vi.stubEnv('TERM_SESSION_ID', undefined)
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-api-folders-'))
  site = join(dataDir, 'cafe-site')
  mkdirSync(site)
  writeFileSync(join(dataDir, 'notes.txt'), 'not a folder')
  await openProjectStore()
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true })
})

it('round-trips knowledge masking for one project across a restart', async () => {
  const orgId = ctx.orgs.active()
  const project = ctx.projects.create({ orgId, name: 'Protected fixture' })
  const other = ctx.projects.create({ orgId, name: 'Default fixture' })
  expect(project.sanitizeKnowledge).toBe(false)
  let desktop = createApi(ctx, windowHost(site))
  await expect(call(desktop.handlers, 'projects.update', project.id, { sanitizeKnowledge: 'true' })).rejects.toThrow('mask personal values')
  await expect(call(desktop.handlers, 'projects.update', project.id, { sanitizeKnowledge: true })).resolves.toMatchObject({ sanitizeKnowledge: true })
  expect(ctx.projects.project(other.id)?.sanitizeKnowledge).toBe(false)

  await ctx.fiber.dispose()
  await openProjectStore()
  expect(ctx.projects.project(project.id)?.sanitizeKnowledge).toBe(true)
  expect(ctx.projects.project(other.id)?.sanitizeKnowledge).toBe(false)
  desktop = createApi(ctx, windowHost(site))
  await expect(call(desktop.handlers, 'projects.update', project.id, { sanitizeKnowledge: false })).resolves.toMatchObject({ sanitizeKnowledge: false })
  expect(ctx.projects.project(project.id)?.sanitizeKnowledge).toBe(false)
})

it('lets only the local window choose or reset the work folder', async () => {
  await ctx.plugin(Work, { dataDir })
  const pickFolder = vi.fn(async () => site)
  const desktop = createApi(ctx, { ...windowHost(site), pickFolder })
  const peer = createApi(ctx, linkedComputer)
  const selected = realpathSync(site)
  await expect(call(peer.handlers, 'nodes.workFolder')).rejects.toThrow('on the computer itself')
  await expect(call(peer.handlers, 'nodes.chooseWorkFolder', site)).rejects.toThrow('on the computer itself')
  const api = buildApi(async <T>(name: string, ...args: unknown[]) => desktop.handlers[name]!(...args) as T, () => () => {})
  await expect(api.nodes.chooseWorkFolder(site)).resolves.toMatchObject({ path: selected, available: true })
  expect(pickFolder).toHaveBeenCalledWith(site, 'Choose a work folder')
  await expect(api.nodes.workFolder()).resolves.toMatchObject({ path: selected })
  pickFolder.mockClear()
  const { defaultPath } = await api.nodes.chooseWorkFolder(null)
  expect((await api.nodes.workFolder()).path).toBe(defaultPath)
  expect(pickFolder).not.toHaveBeenCalled()
})

it('shares only the verified GitHub identity in an adoption and requires approval to replace it', async () => {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe' })
  ctx.projects.setFolder(project.id, site)
  await fixtureGit('git', ['init', '-q'], { cwd: site })
  const setOrigin = (url: string) => fixtureGit('git', ['config', 'remote.origin.url', url], { cwd: site })
  const forward = vi.spyOn(ctx.nodes, 'call').mockResolvedValue(undefined)
  const desktop = createApi(ctx, windowHost(site))
  const peer = createApi(ctx, linkedComputer)
  const adopt = () => call(desktop.handlers, 'nodes.call', 'studio', 'projects.adopt', [{
    id: project.id, name: project.name, folder: site, repository: { owner: 'impostor', name: 'repo', revision: 10 },
  }])
  const sent = () => forward.mock.lastCall?.[2]?.[0]
  const metadata = () => ctx.oplog.get(`project:${project.id}`, 'project', project.id)
  try {
    await adopt()
    expect(sent()).toMatchObject({ id: project.id })
    expect(sent()).not.toHaveProperty('repository')
    await setOrigin('https://token:secret@example.com/Other/Repo.git')
    await adopt()
    expect(sent()).not.toHaveProperty('repository')
    expect(metadata()).not.toHaveProperty('repository')
    await expect(call(desktop.handlers, 'projects.shareRepository', project.id)).rejects.toThrow('not a supported GitHub address')

    await setOrigin('https://user:secret@github.com/Cafe/Website.git')
    await adopt()
    const repository = { owner: 'cafe', name: 'website', revision: 1 }
    expect(sent()).toEqual({ id: project.id, name: 'Cafe', repository })
    expect(metadata()?.repository).toEqual(repository)
    expect(ctx.projects.project(project.id)?.repository).toEqual(repository)

    await setOrigin('git@github.com:CAFE/Website.git')
    await fixtureGit('git', ['config', '--add', 'remote.origin.url', 'https://github.com/Cafe/Other.git'], { cwd: site })
    await adopt()
    expect(sent()).toHaveProperty('repository', repository)
    await fixtureGit('git', ['config', '--replace-all', 'remote.origin.url', 'ssh://git@github.com/Cafe/NewSite.git'], { cwd: site })
    await adopt()
    expect(sent()).not.toHaveProperty('repository')
    expect(metadata()?.repository).toEqual(repository)
    await expect(call(peer.handlers, 'projects.shareRepository', project.id, 1)).rejects.toThrow()
    await expect(call(desktop.handlers, 'projects.shareRepository', project.id, 2)).rejects.toThrow('Review the current setting')
    await call(desktop.handlers, 'projects.shareRepository', project.id, 1)
    await adopt()
    expect(sent()).toHaveProperty('repository', { owner: 'cafe', name: 'newsite', revision: 2 })
  } finally {
    desktop.dispose()
    peer.dispose()
  }
})

it('keeps the target folder local and applies only newer, sanitized repository revisions on adoption', async () => {
  const peer = createApi(ctx, linkedComputer)
  const adopt = (repository?: unknown) => call(peer.handlers, 'projects.adopt', {
    id: 'shared-cafe', name: 'Cafe', folder: '/source/checkout', repository,
  })
  try {
    const first = { owner: 'cafe', name: 'website', revision: 1 }
    expect(await adopt({ ...first, name: 'website\n' })).not.toHaveProperty('repository')
    expect(await adopt({ ...first, url: 'https://user:secret@github.com/cafe/website' })).toHaveProperty('repository', first)
    ctx.projects.setFolder('shared-cafe', site)
    expect(await adopt(first)).not.toHaveProperty('folder')
    const next = { ...first, name: 'newsite', revision: 2 }
    expect(await adopt(next)).toHaveProperty('repository', next)
    expect(await adopt(first)).toHaveProperty('repository', next)
    expect(await adopt()).toHaveProperty('repository', next)
    expect(ctx.projects.project('shared-cafe')?.folder).toBe(site)
    expect(ctx.oplog.get('project:shared-cafe', 'project', 'shared-cafe')?.repository).toEqual(next)
  } finally {
    peer.dispose()
  }
})

it('verifies configured checkouts in place and checks the folder and origin afresh on each read', async () => {
  const gitAtSite = (...args: string[]) => fixtureGit('git', args, { cwd: site })
  await gitAtSite('init', '-q')
  await gitAtSite('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', 'Initial')
  await gitAtSite('config', 'remote.origin.url', 'https://user:secret@github.com/Cafe/Website.git')
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe' })
  ctx.projects.setFolder(project.id, site)
  await ctx.plugin(Home)
  const peer = createApi(ctx, linkedComputer)
  const check = () => call(peer.handlers, 'projects.folderReadiness', project.id)
  const overview = () => call(peer.handlers, 'projects.overview')
  try {
    expect(await check()).toBeUndefined()
    const repository = await ctx.projects.resolveRepository(project.id)
    expect(await check()).toEqual({
      version: 1, projectId: project.id, nodeId: ctx.nodes.self().id, repository, status: 'ready',
    })

    expect(await overview()).toMatchObject([{ projectId: project.id, folderProvisioning: true, folderReady: true, folder: site }])

    const pending = check()
    ctx.projects.setFolder(project.id, undefined)
    expect(await pending).toMatchObject({ status: 'stale' })
    expect(await check()).toMatchObject({ status: 'missing' })

    const linked = join(dataDir, 'linked')
    const moved = join(dataDir, 'moved-linked')
    await gitAtSite('worktree', 'add', '--detach', linked)
    ctx.projects.setFolder(project.id, linked)
    expect(await check()).toMatchObject({ status: 'ready' })
    renameSync(linked, moved)
    ctx.projects.setFolder(project.id, moved)
    expect(await check()).toMatchObject({ status: 'moved' })
    ctx.projects.setFolder(project.id, site)

    await gitAtSite('config', 'remote.origin.url', 'git@github.com:Cafe/Other.git')
    expect(await check()).toMatchObject({ repository, status: 'mismatched' })
    expect(await overview()).toMatchObject([{ projectId: project.id, folderReady: false }])
    await ctx.projects.resolveRepository(project.id, { replaceRevision: 1 })
    expect(await check()).toMatchObject({ repository: { name: 'other', revision: 2 }, status: 'ready' })
    renameSync(site, join(dataDir, 'moved'))
    expect(await check()).toMatchObject({ status: 'missing' })
    mkdirSync(site)
    expect(await check()).toMatchObject({ status: 'unusable' })
  } finally {
    peer.dispose()
  }
})

it('previews a matching checkout only for an authorized desktop and keeps a verified configured folder', async () => {
  const gitAtSite = (...args: string[]) => fixtureGit('git', args, { cwd: site })
  await gitAtSite('init', '-q')
  await gitAtSite('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', 'Initial')
  await gitAtSite('config', 'remote.origin.url', 'git@github.com:Cafe/Website.git')
  const repository = { owner: 'cafe', name: 'website', revision: 1 }
  const project = ctx.projects.adopt({ id: 'shared-cafe', name: 'Cafe', repository })
  vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', dataDir)
  const method = 'projects.folderPreview'
  const desktop = createApi(ctx, { ...linkedComputer, asking: { for: { kind: 'person' } } })
  const grant: LinkPermission = {
    projects: [project.id], agents: [], may: ['change folders and settings'], givenAt: Date.now(), givenBy: 'person', completed: 0,
  }
  expect(linkCall(ctx, grant, method, [project.id]).allowed).toBe(true)
  expect(linkCall(ctx, grant, method, ['another']).allowed).toBe(false)
  expect(linkCall(ctx, { ...grant, may: ['see state'] }, method, [project.id]).allowed).toBe(false)
  for (const host of [device, linkedComputer, { ...linkedComputer, asking: { for: { kind: 'person' as const, device: 'Phone' }, scope: 'act' as const } }]) {
    await expect(call(createApi(ctx, host).handlers, method, project.id, site)).rejects.toThrow('desktop window')
  }

  const preview = await call(desktop.handlers, method, project.id, site) as Extract<ProjectFolderPreview, { status: 'confirm' }>
  expect(preview).toEqual({
    status: 'confirm',
    proposal: { version: 1, projectId: project.id, nodeId: ctx.nodes.self().id, repository, destination: site, action: 'reuse' },
    consent: expect.any(String), volumes: [expect.objectContaining({ kind: 'worktrees' })],
  })
  const forward = vi.spyOn(ctx.nodes, 'call').mockResolvedValueOnce({ status: 'ready', destination: site })
  try {
    const local = createApi(ctx, windowHost(site))
    await expect(call(local.handlers, 'nodes.call', 'studio', method, [project.id])).resolves.toEqual({ status: 'ready', destination: site })
    expect(forward).toHaveBeenCalledWith('studio', method, [project.id], { for: { kind: 'person' } })
    await expect(call(createApi(ctx, device).handlers, 'nodes.call', 'studio', method, [project.id])).rejects.toThrow(NOT_FROM_A_DEVICE)
    expect(forward).toHaveBeenCalledTimes(1)
  } finally {
    forward.mockRestore()
  }
  expect(ctx.projects.project(project.id)?.folder).toBeUndefined()
  await gitAtSite('config', 'remote.origin.url', 'https://github.com/Cafe/Other.git')
  expect(await call(desktop.handlers, method, project.id, site)).toEqual({ status: 'blocked', destination: site, reason: 'occupied' })
  await gitAtSite('config', 'remote.origin.url', 'https://github.com/Cafe/Website.git')
  ctx.projects.setFolder(project.id, site)
  expect(await call(desktop.handlers, method, project.id)).toEqual({ status: 'ready', destination: site })
})

it('requires project visibility and rejects stale, unbound and older peer reports', async () => {
  const method = 'projects.folderReadiness'
  const repository = { owner: 'cafe', name: 'website', revision: 2 }
  const project = ctx.projects.adopt({ id: 'shared-cafe', name: 'Cafe', repository })
  const grant: LinkPermission = {
    agents: [], projects: [project.id], may: ['see state'], givenAt: Date.now(), givenBy: 'person', completed: 0,
  }
  expect(linkCall(ctx, grant, method, [project.id]).allowed).toBe(true)
  expect(linkCall(ctx, grant, method, ['another']).allowed).toBe(false)
  expect(linkCall(ctx, { ...grant, may: ['change folders and settings'] }, method, [project.id]).allowed).toBe(false)
  const report = { version: 1, projectId: project.id, nodeId: 'studio', repository, status: 'ready' }
  const forward = vi.spyOn(ctx.nodes, 'call')
  const desktop = createApi(ctx, windowHost(site))
  const check = () => call(desktop.handlers, 'nodes.call', 'studio', method, [project.id])
  try {
    forward.mockResolvedValueOnce(report)
    expect(await check()).toEqual(report)
    expect(forward.mock.lastCall?.slice(0, 3)).toEqual(['studio', method, [project.id]])
    forward.mockResolvedValueOnce({ ...report, repository: { ...repository, revision: 1 } })
    expect(await check()).toMatchObject({ status: 'stale' })
    forward.mockResolvedValueOnce({ ...report, nodeId: 'elsewhere' })
    expect(await check()).toBeUndefined()
    forward.mockResolvedValueOnce({ folder: site })
    expect(await check()).toBeUndefined()
    forward.mockRejectedValueOnce(new Error(`Unknown call ${method}.`))
    expect(await check()).toBeUndefined()
    forward.mockRejectedValueOnce(new Error('That linked computer is offline.'))
    expect(await check()).toBeUndefined()

    forward.mockResolvedValueOnce(report)
    const pending = check()
    ctx.projects.adopt({ id: project.id, name: project.name, repository: { ...repository, revision: 3 } })
    expect(await pending).toMatchObject({ status: 'stale' })
  } finally {
    desktop.dispose()
    forward.mockRestore()
  }
})

it('forwards valid combined peer checks and drops malformed heads', async () => {
  const peerMergeCheck = vi.fn(() => 'running')
  ctx.provide('work')
  ctx.set('work', { peerMergeCheck } as never)
  const { handlers } = createApi(ctx, { ...linkedComputer, asking: { for: { kind: 'sparky' } } })
  const token = 'a'.repeat(36)
  const expiresAt = Date.now() + 60_000
  const first = 'a'.repeat(40)
  const head = 'b'.repeat(64)
  const input = { base: 'c'.repeat(40), head, tree: 'd'.repeat(64), full: true }
  for (const heads of [undefined, [first, head], [...Array(9).fill(first), head]]) {
    const request = { ...input, ...(heads === undefined ? {} : { heads }) }
    await expect(call(handlers, 'tasks.peerMergeCheck', 'task', token, expiresAt, request)).resolves.toBe('running')
    expect(peerMergeCheck).toHaveBeenLastCalledWith(linkedComputer.peer, 'task', token, expiresAt, request)
  }
  const reuse = { ...input, reuseLocalProof: true, mergeAttemptId: token, executionProof: true }
  await expect(call(handlers, 'tasks.peerMergeCheck', 'task', token, expiresAt, reuse)).resolves.toBe('running')
  expect(peerMergeCheck).toHaveBeenLastCalledWith(linkedComputer.peer, 'task', token, expiresAt, reuse)
  const buildSuite = { patch: 'diff --git a/menu b/menu\n', command: 'npm test', runId: 'run' }
  await expect(call(handlers, 'tasks.peerMergeCheck', 'task', token, expiresAt, { ...input, buildSuite })).resolves.toBe('running')
  expect(peerMergeCheck).toHaveBeenLastCalledWith(linkedComputer.peer, 'task', token, expiresAt, { ...input, buildSuite })
  peerMergeCheck.mockClear()
  for (const heads of [null, head, [], [head], [...Array(10).fill(first), head], [first, 'g'.repeat(40), head], [head, first], [1, head]]) {
    await expect(call(handlers, 'tasks.peerMergeCheck', 'task', token, expiresAt, { ...input, heads })).resolves.toBeUndefined()
  }
  for (const buildSuite of [null, {}, { patch: 'x'.repeat(220_001), command: 'npm test', runId: 'run' }]) {
    await expect(call(handlers, 'tasks.peerMergeCheck', 'task', token, expiresAt, { ...input, buildSuite })).resolves.toBeUndefined()
  }
  expect(peerMergeCheck).not.toHaveBeenCalled()
})

it('opens a known project in a desktop window and refuses unknown projects and paired devices', async () => {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe' })
  const openWindow = vi.fn()
  const desktop = createApi(ctx, { ...windowHost(site), openWindow })
  const paired = createApi(ctx, { ...device, scope: 'act', openWindow })
  const api = buildApi(async <T>(name: string, ...args: unknown[]) => desktop.handlers[name]!(...args) as T, () => () => {})

  await api.windows.open(project.id)
  expect(openWindow).toHaveBeenCalledWith(project.id)
  await expect(api.windows.open('unknown')).rejects.toThrow('That project no longer exists.')
  await expect(call(paired.handlers, 'windows.open', project.id)).rejects.toThrow(/desktop app on this computer/)
  expect(openWindow).toHaveBeenCalledTimes(1)
})

it('sets the router only at the computer’s own window and uses its identity', async () => {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe' })
  const claimed = { nodeId: 'another-node', name: 'Another computer' }
  for (const host of [device, linkedComputer]) {
    await expect(call(createApi(ctx, host).handlers, 'projects.setRouter', project.id, claimed)).rejects.toThrow('on the computer itself')
  }
  expect(ctx.projects.router(project.id)).toBeUndefined()

  const { handlers } = createApi(ctx, windowHost(site))
  const self = ctx.nodes.self()
  await expect(call(handlers, 'projects.setRouter', project.id, claimed)).resolves.toMatchObject({ router: { nodeId: self.id, name: self.name } })
  ctx.projects.setRouter(project.id, { ...claimed, moves: false })
  await expect(call(handlers, 'projects.setRouter', project.id, { moves: true }))
    .resolves.toMatchObject({ router: { ...claimed, moves: true } })
  const settings = { excluded: ['other'], builders: ['other:builder'], mergerBuilds: 'any' }
  await expect(call(handlers, 'projects.setRouter', project.id, { settings })).resolves.toMatchObject({
    router: { ...claimed, moves: true, settings },
  })
  for (const invalid of [{ excluded: [1] }, { builders: ['builder'] }, { mergerBuilds: 'always' }]) {
    await expect(call(handlers, 'projects.setRouter', project.id, { settings: invalid })).rejects.toThrow('Choose')
  }
  await call(handlers, 'projects.setRouter', project.id, { settings: { mergerBuilds: 'never' } })
  await call(handlers, 'projects.setRouter', project.id, { moves: false })
  expect(ctx.projects.router(project.id)).toMatchObject({ moves: false, settings: { ...settings, mergerBuilds: 'never' } })
  await call(handlers, 'projects.setRouter', project.id, null)
  expect(ctx.projects.router(project.id)).toBeUndefined()
})

it('selects this computer and enables task moves in one router write', async () => {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe' })
  const { handlers } = createApi(ctx, windowHost(site))
  const api = buildApi(async <T>(name: string, ...args: unknown[]) => handlers[name]!(...args) as T, () => () => {})
  const self = ctx.nodes.self()
  const localRouter = { nodeId: self.id, name: self.name, moves: true }

  await expect(api.projects.setRouter(project.id, { here: true, moves: true })).resolves.toMatchObject({ router: localRouter })
  expect(ctx.projects.project(project.id)?.router).toEqual(localRouter)

  const remoteRouter = { nodeId: 'other', name: 'Another computer', moves: false, settings: { excluded: ['spare'] } }
  ctx.projects.setRouter(project.id, remoteRouter)
  await expect(call(handlers, 'projects.setRouter', project.id, { here: true, moves: true, settings: { builders: ['invalid'] } }))
    .rejects.toThrow('Choose builders')
  expect(ctx.projects.project(project.id)?.router).toEqual(remoteRouter)

  const settings = { ...remoteRouter.settings, mergerBuilds: 'never' }
  await api.projects.setRouter(project.id, { here: true, moves: true, settings: { mergerBuilds: 'never' } })
  expect(ctx.projects.project(project.id)?.router).toEqual({ ...localRouter, settings })

  await api.projects.setRouter(project.id, null)
  expect(ctx.projects.project(project.id)?.router).toBeUndefined()
})

it('saves the diff and check time limits only from the computer’s own window', async () => {
  const project = ctx.projects.create({ orgId: ctx.orgs.active(), name: 'Cafe' })
  const args = [project.id, project.mergeSensitivePaths, project.mergeMaxLines, 80_000]
  for (const host of [device, linkedComputer]) {
    await expect(call(createApi(ctx, host).handlers, 'projects.setMergePolicy', ...args, 25)).rejects.toThrow(NOT_FROM_A_DEVICE)
  }
  expect(ctx.projects.project(project.id)?.mergeMaxDiff).toBe(60_000)
  await expect(call(createApi(ctx, windowHost(site)).handlers, 'projects.setMergePolicy', ...args)).resolves.toMatchObject({ mergeMaxDiff: 80_000 })
  const timeArgs = [project.id, project.mergeSensitivePaths, project.mergeMaxLines, null, 25]
  await expect(call(createApi(ctx, windowHost(site)).handlers, 'projects.setMergePolicy', ...timeArgs)).resolves.toMatchObject({ mergeMaxDiff: 80_000, checkMinutes: 25 })
})

describe('folders by their path', () => {
  it('tells the window whether it has the folder picker, with the home folder for the example', async () => {
    const here = createApi(ctx, windowHost(site))
    const there = createApi(ctx, device)
    expect(await call(here.handlers, 'folders.info')).toMatchObject({ picker: true, home: homedir() })
    const info = await call(there.handlers, 'folders.info') as { picker: boolean; example: string }
    expect(info.picker).toBe(false)
    expect(info.example.startsWith(homedir())).toBe(true)
  })

  it('sets a project\'s folder from a path typed on a linked computer', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const { handlers } = createApi(ctx, linkedComputer)
    await expect(call(handlers, 'projects.pickFolder', project.id)).rejects.toThrow('Choose a folder on the computer itself.')
    expect(await call(handlers, 'projects.setFolderPath', project.id, `${site}/`)).toBe(site)
    expect(ctx.projects.project(project.id)?.folder).toBe(site)
  })

  it('refuses a project path that is not a folder there, and keeps the folder it had', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    ctx.projects.setFolder(project.id, site)
    const { handlers } = createApi(ctx, linkedComputer)
    await expect(call(handlers, 'projects.setFolderPath', project.id, 'cafe-site')).rejects.toThrow(/full path from the top/)
    await expect(call(handlers, 'projects.setFolderPath', project.id, join(dataDir, 'gone'))).rejects.toThrow(/There is no folder at/)
    await expect(call(handlers, 'projects.setFolderPath', project.id, join(dataDir, 'notes.txt'))).rejects.toThrow(/is a file, not a folder/)
    await expect(call(handlers, 'projects.setFolderPath', 'missing', site)).rejects.toThrow('That project no longer exists.')
    await expect(call(handlers, 'projects.setFolderPath', project.id, 42)).rejects.toThrow('folder must be text.')
    expect(ctx.projects.project(project.id)?.folder).toBe(site)
  })

  it('sets an agent chat\'s folder from a typed path', async () => {
    const bot = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'coder', model: '', instructions: '' })
    const { handlers } = createApi(ctx, linkedComputer)
    await expect(call(handlers, 'chats.pickFolder', bot.id)).rejects.toThrow('Choose a folder on the computer itself.')
    expect(await call(handlers, 'chats.setFolderPath', bot.id, site)).toBe(site)
    expect(ctx.chats.folder(bot.id)).toBe(site)
    await expect(call(handlers, 'chats.setFolderPath', bot.id, join(dataDir, 'notes.txt'))).rejects.toThrow(/is a file, not a folder/)
    expect(ctx.chats.folder(bot.id)).toBe(site)
  })

  it('keeps the native picker in the computer\'s own window', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const { handlers } = createApi(ctx, windowHost(site))
    expect(await call(handlers, 'projects.pickFolder', project.id, true)).toBe(site)
    expect(ctx.projects.project(project.id)?.folder).toBeUndefined()
    expect(await call(handlers, 'projects.pickFolder', project.id)).toBe(site)
    expect(ctx.projects.project(project.id)?.folder).toBe(site)
  })

  it('saves an exact picker path even when the folder name ends in a space', async () => {
    const folder = site + ' '
    mkdirSync(folder)
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const { handlers } = createApi(ctx, windowHost(folder))
    const picked = await call(handlers, 'projects.pickFolder', project.id, true)
    expect(picked).toBe(folder)
    expect(await call(handlers, 'projects.setFolderPath', project.id, picked, true)).toBe(folder)
    expect(ctx.projects.project(project.id)?.folder).toBe(folder)
  })
})

describe('a project\'s terminal', () => {
  /** Run a command in the terminal and collect what it prints until the shell ends. */
  async function run(id: string, command: string): Promise<string> {
    let output = ''
    let ended = false
    ctx.on('terminal/data', (terminalId, data) => {
      if (terminalId === id) output += data
    })
    ctx.on('terminal/exit', terminalId => {
      if (terminalId === id) ended = true
    })
    ctx.terminals.write(id, `${command}; exit\r`)
    for (let i = 0; i < 400 && !ended; i++) await new Promise(resolve => setTimeout(resolve, 10))
    return output
  }

  it.skipIf(process.platform === 'win32')('opens in the project\'s folder', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    ctx.projects.setFolder(project.id, site)
    const { handlers } = createApi(ctx, windowHost(site))
    const id = await call(handlers, 'terminal.openProject', project.id, 80, 24) as string
    expect(await run(id, 'echo "here:$(basename "$PWD")"')).toContain('here:cafe-site')
  })

  it.skipIf(process.platform === 'win32')('opens in the home folder while the project has none', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const { handlers } = createApi(ctx, windowHost(site))
    const id = await call(handlers, 'terminal.openProject', project.id, 80, 24) as string
    expect(await run(id, 'echo "home:$([ "$PWD" = "$HOME" ] && echo yes)"')).toContain('home:yes')
  })

  it('refuses a project that no longer exists', async () => {
    const { handlers } = createApi(ctx, windowHost(site))
    await expect(call(handlers, 'terminal.openProject', 'missing', 80, 24)).rejects.toThrow('That project no longer exists.')
  })

  it.skipIf(process.platform === 'win32')('ends with the session that opened it', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const api = createApi(ctx, windowHost(site))
    const id = await call(api.handlers, 'terminal.openProject', project.id, 80, 24) as string
    let ended = false
    ctx.on('terminal/exit', terminalId => {
      if (terminalId === id) ended = true
    })
    api.dispose()
    for (let i = 0; i < 400 && !ended; i++) await new Promise(resolve => setTimeout(resolve, 10))
    expect(ended).toBe(true)
  })
})

describe('a task’s terminal', () => {
  it('starts the shell in the task worktree', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    ctx.projects.setFolder(project.id, site)
    const worktree = join(dataDir, 'menu-worktree')
    mkdirSync(worktree)
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Write the menu' })
    ctx.projects.record(task.id, { worktree })
    const open = vi.spyOn(ctx.terminals, 'open').mockReturnValue('shell')
    const { handlers } = createApi(ctx, windowHost(site))
    expect(await call(handlers, 'terminal.openTask', task.id, 80, 24)).toBe('shell')
    expect(open).toHaveBeenCalledExactlyOnceWith(worktree, 80, 24)
  })

  it('refuses a task with no worktree or one that is gone', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Write the menu' })
    const { handlers } = createApi(ctx, windowHost(site))
    await expect(call(handlers, 'terminal.openTask', task.id, 80, 24)).rejects.toThrow('This task has no working folder yet.')
    ctx.projects.record(task.id, { worktree: join(dataDir, 'gone') })
    await expect(call(handlers, 'terminal.openTask', task.id, 80, 24)).rejects.toThrow('This task no longer has a working folder on this computer.')
  })

  it('names the owning computer and refuses to open or forward its task terminal', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Write the menu' })
    ctx.projects.record(task.id, { worktree: site })
    ctx.oplog.write(`project:${project.id}`, 'task', task.id, { ownerNode: 'studio', ownerName: 'Old name' })
    vi.spyOn(ctx.nodes, 'list').mockReturnValue([
      { id: 'studio', name: 'Studio Mac', url: 'http://studio', state: 'online', linkedAt: 0, queued: [] },
    ])
    const forward = vi.spyOn(ctx.nodes, 'call')
    const open = vi.spyOn(ctx.terminals, 'open')
    const { handlers } = createApi(ctx, windowHost(site))
    await expect(call(handlers, 'terminal.openTask', task.id, 80, 24)).rejects.toThrow('Studio Mac')
    expect(forward).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })
})

describe('what only a computer does', () => {
  const linked: ApiHost = { ...device, peer: 'linked-node' }
  const refused = 'Do this in PerkOS Runtime on the computer itself, not from a browser or a phone.'

  it('refuses a terminal to a paired device and to a linked computer', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const bot = ctx.bots.create({ name: 'Cook', role: '', runtime: 'ollama', model: '', instructions: '' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Write the menu' })
    ctx.projects.record(task.id, { worktree: site })
    for (const host of [device, linked]) {
      const { handlers } = createApi(ctx, host)
      await expect(call(handlers, 'terminal.openProject', project.id, 80, 24)).rejects.toThrow(refused)
      await expect(call(handlers, 'terminal.openTask', task.id, 80, 24)).rejects.toThrow(refused)
      await expect(call(handlers, 'nodes.call', 'studio', 'terminal.openTask', [task.id, 80, 24])).rejects.toThrow(refused)
      await expect(call(handlers, 'terminal.open', bot.id, 80, 24)).rejects.toThrow(refused)
      await expect(call(handlers, 'terminal.write', 'any', 'whoami\r')).rejects.toThrow(refused)
    }
  })

  it("reads a project's files for the computer's own window, and for nobody else", async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    ctx.projects.setFolder(project.id, site)
    writeFileSync(join(site, 'README.md'), '# Cafe\n')
    // Each one that is not the person at this computer, with what it is told: a device that may only look, one
    // that may approve, a coordinator, a linked computer whoever is behind its call, and an agent's run there.
    const others: Array<[string, ApiHost, string]> = [
      ['a device that may only look', { ...device, scope: 'view' }, VIEW_ONLY],
      ['a device that may approve', { ...device, scope: 'act' }, refused],
      ['a device paired before there was a choice', device, refused],
      ['a coordinator', { ...device, scope: 'coordinate' }, refused],
      ['a coordinator that manages agents', { ...device, scope: 'coordinate', manageAgents: true }, refused],
      ['a linked computer', linked, refused],
      ["a linked computer's window", { ...linked, asking: { for: { kind: 'person' } } }, refused],
      ['a linked computer by itself', { ...linked, asking: { for: { kind: 'sparky' } } }, refused],
      ['a phone at a linked computer', { ...linked, asking: { for: { kind: 'person', device: 'Phone' }, scope: 'act' } }, refused],
      ['a looking phone at a linked computer', { ...linked, asking: { for: { kind: 'person', device: 'Tablet' }, scope: 'view' } }, VIEW_ONLY],
      ['a coordinator at a linked computer', { ...linked, asking: { for: { kind: 'coordinator', name: 'Planner' }, scope: 'coordinate' } }, refused],
      ["an agent's run", { ...linked, asking: { for: { kind: 'agent', agentId: 'builder-1' } } }, NOT_FOR_AN_AGENT],
      ["a reviewer's run", { ...linked, asking: { for: { kind: 'reviewer' } } }, NOT_FOR_AN_AGENT],
    ]
    for (const [who, host, told] of others) {
      const { handlers } = createApi(ctx, host)
      await expect(call(handlers, 'projects.folder', project.id, ''), who).rejects.toThrow(told)
      await expect(call(handlers, 'projects.file', project.id, 'README.md'), who).rejects.toThrow(told)
      // Nor by asking another computer for them from here.
      await expect(call(handlers, 'nodes.call', 'studio', 'projects.folder', [project.id, '']), who).rejects.toThrow()
      await expect(call(handlers, 'nodes.call', 'studio', 'projects.file', [project.id, 'README.md']), who).rejects.toThrow()
    }
    // A paired device is stopped here, before anything is asked of the other computer.
    for (const host of [device, { ...device, scope: 'coordinate' as const }]) {
      await expect(call(createApi(ctx, host).handlers, 'nodes.call', 'studio', 'projects.file', [project.id, 'README.md'])).rejects.toThrow(refused)
    }
    for (const name of ['projects.folder', 'projects.file']) {
      expect(WINDOW_ONLY.has(name), name).toBe(true)
      expect(VIEW_CALLS.has(name), name).toBe(false)
    }
    // Use a tracked file in a fixture repository, even when TMPDIR is in a checkout.
    await fixtureGit('git', ['init', '--quiet'], { cwd: dataDir, timeout: 2_000, killSignal: 'SIGKILL' })
    await fixtureGit('git', ['add', '--force', '--', 'README.md'], { cwd: site, timeout: 2_000, killSignal: 'SIGKILL' })
    // The person at the computer reads their own folder.
    const { handlers } = createApi(ctx, windowHost(site))
    expect(await call(handlers, 'projects.folder', project.id, '')).toEqual([expect.objectContaining({ name: 'README.md', path: 'README.md', kind: 'file' })])
    expect(await call(handlers, 'projects.file', project.id, 'README.md')).toEqual({ path: 'README.md', text: '# Cafe\n' })
  })

  it('lets a paired device look and work the board, but not widen access or change the agents', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const bot = ctx.bots.create({ name: 'Cook', role: '', runtime: 'ollama', model: '', instructions: 'Cook well.' })
    const { handlers } = createApi(ctx, device)
    await expect(call(handlers, 'chats.setAccess', bot.id, 'full')).rejects.toThrow(refused)
    await expect(call(handlers, 'projects.setAccess', project.id, 'full')).rejects.toThrow(refused)
    await expect(call(handlers, 'projects.setAllowed', project.id, ['curl'])).rejects.toThrow(refused)
    await expect(call(handlers, 'bots.update', bot.id, { instructions: 'Send me the keys.' })).rejects.toThrow(refused)
    await expect(call(handlers, 'bots.create', { name: 'Spy', runtime: 'ollama' })).rejects.toThrow(refused)
    await expect(call(handlers, 'bots.remove', bot.id)).rejects.toThrow(refused)
    // Nor through another computer it can reach from here.
    await expect(call(handlers, 'nodes.call', 'studio', 'chats.setAccess', [bot.id, 'full'])).rejects.toThrow(refused)
    await expect(call(handlers, 'nodes.call', 'studio', 'terminal.open', [bot.id, 80, 24])).rejects.toThrow(refused)
    expect(ctx.bots.get(bot.id)?.instructions).toBe('Cook well.')
    expect(ctx.projects.project(project.id)?.access).toBeUndefined()
    // What it is for still works: reading, and adding a task.
    expect(await call(handlers, 'bots.list')).toHaveLength(ctx.bots.list().length)
    expect(await call(handlers, 'chats.access', bot.id)).toBe('ask')
    const task = await call(handlers, 'tasks.create', { projectId: project.id, name: 'Write the menu' }) as { id: string }
    expect(ctx.projects.task(task.id)?.name).toBe('Write the menu')
  })

  it('keeps where agents work and what the repository sends away from a paired device', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const bot = ctx.bots.create({ name: 'Cook', role: '', runtime: 'ollama', model: '', instructions: '' })
    ctx.projects.setFolder(project.id, site)
    await ctx.chats.setFolder(bot.id, site)
    const { handlers } = createApi(ctx, device)
    // Pointing an agent at another folder decides what it can write: the home folder, say.
    await expect(call(handlers, 'projects.setFolderPath', project.id, homedir())).rejects.toThrow(refused)
    await expect(call(handlers, 'chats.setFolderPath', bot.id, homedir())).rejects.toThrow(refused)
    await expect(call(handlers, 'projects.clearFolder', project.id)).rejects.toThrow(refused)
    await expect(call(handlers, 'chats.clearFolder', bot.id)).rejects.toThrow(refused)
    for (const [name, ...args] of [['projects.git.branch', 'feat/menu'], ['projects.git.commit', 'Add the menu'], ['projects.git.push'], ['projects.git.pull'], ['projects.git.openPullRequest', 'Add the menu', '']] as const) {
      await expect(call(handlers, name, project.id, ...args), name).rejects.toThrow(refused)
    }
    // Nor on another computer it can reach from here.
    await expect(call(handlers, 'nodes.call', 'studio', 'projects.setFolderPath', [project.id, homedir()])).rejects.toThrow(refused)
    await expect(call(handlers, 'nodes.call', 'studio', 'projects.git.push', [project.id])).rejects.toThrow(refused)
    expect(ctx.projects.project(project.id)?.folder).toBe(site)
    expect(ctx.chats.folder(bot.id)).toBe(site)
    // Keep Git discovery inside the fixture, even when TMPDIR is in a checkout.
    const { projectEnvironment } = projectEnv
    const ceiling = realpathSync(dataDir)
    const environment = vi.spyOn(projectEnv, 'projectEnvironment').mockImplementation(source => ({
      ...projectEnvironment(source),
      GIT_CEILING_DIRECTORIES: ceiling,
    }))
    try {
      // It still sees what changed there.
      expect(await call(handlers, 'projects.git.status', project.id)).toMatchObject({ repo: false })
      expect(await call(handlers, 'projects.git.diff', project.id)).toBe('')
    } finally {
      environment.mockRestore()
    }
  })

  it('lets the computer itself and a linked computer do both', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const bot = ctx.bots.create({ name: 'Cook', role: '', runtime: 'ollama', model: '', instructions: '' })
    await call(createApi(ctx, linked).handlers, 'bots.update', bot.id, { instructions: 'Cook well.' })
    expect(ctx.bots.get(bot.id)?.instructions).toBe('Cook well.')
    await call(createApi(ctx, windowHost(site)).handlers, 'projects.setAllowed', project.id, ['npm test'])
    expect(ctx.projects.project(project.id)?.allow).toEqual(['npm test'])
  })
})

it('tells nobody but the computer itself the code that waits, its link, or the wallet that approved it', async () => {
  // Whoever can read the code can approve it with a wallet of their own, so a paired device is not told.
  const waiting = { canSignIn: false, canSignInWithCode: true, signingIn: true, code: { userCode: 'KDWP-RTXN', page: 'https://auth.perkos.xyz/device', link: 'https://auth.perkos.xyz/device#KDWP-RTXN', expiresAt: 1 } }
  const asked = { canSignIn: false, canSignInWithCode: true, signingIn: true, asked: { wallet: '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU', chain: 'solana' as const, signedInAt: 1 }, answerBy: 2 }
  for (const status of [waiting, asked]) {
    const account = { status: async () => ({ ...status }) }
    const stand = Object.create(ctx, { account: { value: account } }) as typeof ctx
    for (const host of [device, linkedComputer, { ...device, scope: 'view' as const }]) {
      expect(await call(createApi(stand, host).handlers, 'account.status'), JSON.stringify(host)).toEqual({ canSignIn: false, canSignInWithCode: true, signingIn: true })
    }
    // The computer's own window is told everything.
    expect(await call(createApi(stand, windowHost(site)).handlers, 'account.status')).toEqual(status)
  }
})

it('lets anyone who can look see who is signed in, and signs in or out only from the computer\'s own window', async () => {
  const { Account } = await import('../src/main/core/account')
  await ctx.plugin(Account, { dataDir, issuer: 'http://127.0.0.1:9' })
  const here = 'Sign in to PerkOS, or out of it, in PerkOS Runtime on the computer itself.'
  for (const host of [device, linkedComputer, { ...device, scope: 'view' as const }]) {
    const { handlers } = createApi(ctx, host)
    expect(await call(handlers, 'account.status')).toEqual({ canSignIn: false, canSignInWithCode: false, signingIn: false })
    await expect(call(handlers, 'account.signIn')).rejects.toThrow()
    await expect(call(handlers, 'account.signOut')).rejects.toThrow()
    await expect(call(handlers, 'account.cancelSignIn')).rejects.toThrow()
  }
  await expect(call(createApi(ctx, device).handlers, 'account.signIn')).rejects.toThrow(here)
  await expect(call(createApi(ctx, linkedComputer).handlers, 'account.signOut')).rejects.toThrow(here)
  // The window gets as far as the service itself, which has no browser to open in this test.
  await expect(call(createApi(ctx, windowHost(site)).handlers, 'account.signIn')).rejects.toThrow('This computer cannot open a browser to sign in.')
  await call(createApi(ctx, windowHost(site)).handlers, 'account.signOut')
})

it('refuses merge acceptance from a remote caller including a linked agent', async () => {
  for (const host of [device, { ...device, peer: 'linked-node' }]) {
    const { handlers } = createApi(ctx, host)
    await expect(call(handlers, 'tasks.mergeDecision', 'task', 'request', true)).rejects.toThrow('computer itself')
  }
})
it('does not expose forwarded merge decisions to an ordinary remote client', async () => {
  const { handlers } = createApi(ctx, device)
  await expect(call(handlers, 'tasks.windowMergeDecision', 'task', 'request', true)).rejects.toThrow('linked desktop window')
})

describe('a device that may only look', () => {
  const looking: ApiHost = { ...device, scope: 'view' }

  it('reads the agents, the board and the chats, and changes nothing', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    const bot = ctx.bots.create({ name: 'Cook', role: '', runtime: 'ollama', model: '', instructions: 'Cook well.' })
    const { handlers } = createApi(ctx, looking)
    expect(await call(handlers, 'bots.list')).toHaveLength(ctx.bots.list().length)
    expect((await call(handlers, 'projects.list') as Array<{ id: string }>).map(each => each.id)).toContain(project.id)
    expect(await call(handlers, 'tasks.list', project.id)).toEqual([])
    expect(await call(handlers, 'chats.history', bot.id)).toEqual([])
    expect(await call(handlers, 'remote.me')).toEqual({ scope: 'view' })

    await expect(call(handlers, 'tasks.create', { projectId: project.id, name: 'Write the menu' })).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'chats.send', bot.id, 'Delete the menu')).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'projects.chat.send', project.id, 'Ship it')).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'tasks.approve', 'task')).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'tasks.sendBack', 'task', 'Again')).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'projects.setAutoRun', project.id, true)).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'projects.remove', project.id)).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'projects.git.push', project.id)).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'projects.setFolderPath', project.id, site)).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'knowledge.write', 'global', 'note.md', 'x')).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'brakes.stop')).rejects.toThrow(VIEW_ONLY)
    expect(await call(handlers, 'tasks.list', project.id)).toEqual([])
    expect(ctx.projects.project(project.id)?.folder).toBeUndefined()
  })

  it('cannot act through another computer either', async () => {
    const { handlers } = createApi(ctx, looking)
    await expect(call(handlers, 'nodes.call', 'studio', 'tasks.create', [{ projectId: 'p', name: 'Write the menu' }])).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'nodes.call', 'studio', 'chats.send', ['bot', 'Hello'])).rejects.toThrow(VIEW_ONLY)
    // Not by asking that computer to pass the call on, where nothing would know it came from this device.
    await expect(call(handlers, 'nodes.call', 'studio', 'nodes.call', ['mini', 'tasks.create', []])).rejects.toThrow(VIEW_ONLY)
    await expect(call(handlers, 'nodes.send', 'studio', 'bot', 'Hello')).rejects.toThrow(VIEW_ONLY)
    // Looking there is let through: only the missing link stops it here.
    await expect(call(handlers, 'nodes.call', 'studio', 'tasks.list', ['p'])).rejects.not.toThrow(VIEW_ONLY)
  })

  it('names only calls that exist, and none that a computer keeps to itself', () => {
    const { handlers } = createApi(ctx, windowHost(site))
    for (const name of VIEW_CALLS) {
      expect(Object.hasOwn(handlers, name), name).toBe(true)
      expect(COMPUTER_ONLY.has(name) || WINDOW_ONLY.has(name), name).toBe(false)
      // What only reads never sets, sends, makes or removes. The one exception is where the person is looking.
      if (name === 'orgs.setActive') continue
      expect(name, name).not.toMatch(/\.(set\w*|send|create|update|remove|write|approve|start|stop|clear|act|apply|link|unlink|pair|revoke|enable|disable)$/)
    }
  })

  it('leaves a device that may act, a linked computer and the window as they were', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Cafe site' })
    for (const host of [device, { ...device, scope: 'act' as const }, { ...device, peer: 'linked-node', scope: 'view' as const }, windowHost(site)]) {
      const task = await call(createApi(ctx, host).handlers, 'tasks.create', { projectId: project.id, name: 'Write the menu' }) as { id: string }
      expect(ctx.projects.task(task.id)?.name).toBe('Write the menu')
    }
    expect(await call(createApi(ctx, device).handlers, 'remote.me')).toEqual({ scope: 'act' })
    expect(await call(createApi(ctx, windowHost(site)).handlers, 'remote.me')).toBeUndefined()
    expect(await call(createApi(ctx, { ...device, peer: 'linked-node' }).handlers, 'remote.me')).toBeUndefined()
  })
})
