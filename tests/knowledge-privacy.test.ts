import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE, type ApiHost } from '../src/main/api'
import { forwardEvents } from '../src/main/events'
import { linkCall, linkEvent } from '../src/main/link-permission'
import { Bots } from '../src/main/core/bots'
import { Knowledge } from '../src/main/core/knowledge'
import { businessScope, noteLabel, strictestLabel } from '../src/shared/knowledge-privacy'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Runtimes } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import { RemoteAccess } from '../src/main/remote'
import { buildApi } from '../src/shared/client'
import { LINK_ACTIONS, type CoreEvent } from '../src/shared/contract'
import { AT_THE_WINDOW, BY_ITSELF } from '../src/shared/initiator'
import { ROUTE_CLASSES } from '../src/shared/model-choice'
import { freePort } from './free-port'
import { linkComputers } from './link-fixture'
import { sharedData } from './shared-data'

const windowHost: ApiHost = { local: true, pickFolder: async () => undefined, openExternal: async () => undefined, confirmPrivateKnowledge: async () => true }
const globalScope = { kind: 'scope', id: 'global' } as const

let root: string
let dataDir: string
let vault: string
let privacyFile: string
let ctx: Context

async function startKnowledge(): Promise<void> {
  ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: {
    available: async () => true, encrypt: async text => Buffer.from(text), decrypt: async data => data.toString(),
  } })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Knowledge, { dir: vault })
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'perkos-knowledge-privacy-'))
  dataDir = join(root, 'data')
  vault = join(root, 'vault')
  privacyFile = join(dataDir, 'knowledge-privacy.json')
  await startKnowledge()
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(root, { recursive: true, force: true })
})

function windowApi() {
  const { handlers } = createApi(ctx, windowHost)
  return buildApi(async <T>(method: string, ...args: unknown[]) => handlers[method]!(...args) as T, () => () => {})
}

function projectScope(orgId = ctx.orgs.defaultOrg().id): string {
  return `project:${ctx.projects.create({ orgId, name: 'Launch' }).id}`
}

function noteIn(scopeId = 'global') {
  return ctx.knowledge.write(scopeId, { title: 'Launch plans', body: 'We launch on Friday.' })
}

it('defaults existing global and project notes to Open without creating a settings file', () => {
  const notes = [noteIn(), noteIn(projectScope())]
  for (const note of notes) {
    for (const route of [...ROUTE_CLASSES, undefined]) expect(ctx.knowledge.readableBy(note, route)).toBe(true)
  }
  expect(existsSync(privacyFile)).toBe(false)
  expect(ctx.knowledge.privacy()).toEqual({ scopes: {}, notes: {} })
})

it('uses the strictest note, project and business label', async () => {
  const api = windowApi()
  const org = ctx.orgs.defaultOrg()
  const business = { kind: 'scope', id: businessScope(org.id) } as const
  const project = { kind: 'scope', id: projectScope(org.id) } as const
  const note = noteIn(project.id)
  const noteTarget = { kind: 'note', id: note.id } as const
  const elsewhere = noteIn(projectScope(ctx.orgs.create('Another business').id))
  const global = noteIn()

  await api.knowledge.setPrivacy(noteTarget, 'private')
  await api.knowledge.setPrivacy(project, 'trusted')
  expect(ctx.knowledge.readableBy(note, 'own-vendor')).toBe(false)

  await api.knowledge.setPrivacy(noteTarget, 'open')
  expect(ctx.knowledge.readableBy(note, 'own-vendor')).toBe(true)
  expect(ctx.knowledge.readableBy(note, 'free')).toBe(false)

  await api.knowledge.setPrivacy(project, 'private')
  await api.knowledge.setPrivacy(noteTarget, 'trusted')
  expect(ctx.knowledge.readableBy(note, 'own-vendor')).toBe(false)

  await api.knowledge.setPrivacy(project, 'open')
  await api.knowledge.setPrivacy(business, 'private')
  expect(ctx.knowledge.readableBy(note, 'local')).toBe(true)
  expect(ctx.knowledge.readableBy(note, 'own-vendor')).toBe(false)
  expect(ctx.knowledge.readableBy(elsewhere, 'free')).toBe(true)
  expect(ctx.knowledge.readableBy(global, 'free')).toBe(true)
})

it('uses the current trusted routes and keeps Private restricted to local routes', async () => {
  const api = windowApi()
  const note = noteIn()
  await api.knowledge.setPrivacy(globalScope, 'trusted')
  const readable = () => ROUTE_CLASSES.filter(route => ctx.knowledge.readableBy(note, route))
  expect(readable()).toEqual(['local', 'own-vendor'])

  await api.runtimes.setTrustedRoute('paid-api', true)
  await api.runtimes.setTrustedRoute('local', false)
  await api.runtimes.setTrustedRoute('own-vendor', false)
  expect(readable()).toEqual(['paid-api'])
  expect(ctx.knowledge.readableBy(note, undefined)).toBe(false)

  await api.knowledge.setPrivacy(globalScope, 'private')
  expect(readable()).toEqual(['local'])
  expect(ctx.knowledge.readableBy(note, undefined)).toBe(false)
})

it.each([
  ['a linked computer', { peer: 'linked', sameAccount: true, asking: AT_THE_WINDOW }],
  ['a paired phone', { scope: 'act' }],
  ['the coordinator', { scope: 'coordinate', manageAgents: true, linkRouter: true }],
] satisfies [string, Partial<ApiHost>][])('refuses privacy changes from %s', (_name, remote) => {
  const { handlers } = createApi(ctx, { ...windowHost, ...remote, local: false })
  expect(() => handlers['knowledge.setPrivacy']!(globalScope, 'private')).toThrow(NOT_FROM_A_DEVICE)
  expect(() => handlers['nodes.call']!('other', 'knowledge.setPrivacy', [globalScope, 'private'])).toThrow(NOT_FROM_A_DEVICE)
  expect(existsSync(privacyFile)).toBe(false)
})

it('persists scope and note labels in the data folder across a restart', async () => {
  const note = noteIn()
  const another = ctx.knowledge.write('global', { title: 'Menu', body: 'Lunch and dinner.' })
  const path = join(vault, note.path)
  const markdown = readFileSync(path, 'utf8')
  const api = windowApi()
  await api.knowledge.setPrivacy(globalScope, 'trusted')
  await api.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
  expect(JSON.parse(readFileSync(privacyFile, 'utf8'))).toEqual({ scopes: { global: 'trusted' }, notes: { [note.id]: 'private' } })
  expect(readFileSync(path, 'utf8')).toBe(markdown)

  await ctx.fiber.dispose()
  await startKnowledge()
  expect(ctx.knowledge.readableBy(ctx.knowledge.read('global', note.id), 'own-vendor')).toBe(false)
  expect(ctx.knowledge.readableBy(ctx.knowledge.read('global', another.id), 'own-vendor')).toBe(true)
  expect(ctx.knowledge.readableBy(another, 'free')).toBe(false)
})

it('rejects invalid labels and keeps notes local if the settings become unreadable', () => {
  const note = noteIn()
  const { handlers } = createApi(ctx, windowHost)
  const set = handlers['knowledge.setPrivacy']!
  expect(() => set(globalScope, '__proto__')).toThrow('valid knowledge privacy label')
  expect(existsSync(privacyFile)).toBe(false)

  const invalid = '{"scopes":{"global":"unexpected"},"notes":{}}'
  writeFileSync(privacyFile, invalid)
  expect(ctx.knowledge.readableBy(note, 'own-vendor')).toBe(false)
  expect(ctx.knowledge.readableBy(note, 'local')).toBe(true)
  expect(ctx.knowledge.privacy()).toEqual({ scopes: {}, notes: {}, unreadable: true })
  expect(() => set(globalScope, 'open')).toThrow('privacy settings are invalid')
  expect(readFileSync(privacyFile, 'utf8')).toBe(invalid)

  writeFileSync(privacyFile, '{"scopes":')
  expect(ctx.knowledge.readableBy(note, 'own-vendor')).toBe(false)
  expect(() => set(globalScope, 'open')).toThrow('privacy settings are invalid')
})

it('shows the labels to the window and a phone, announces each change, and keeps them from linked computers', async () => {
  const note = noteIn()
  const changed = vi.fn()
  ctx.on('knowledge/changed', changed)
  const sent: CoreEvent[] = []
  const stop = forwardEvents(ctx, event => { sent.push(event) })
  const saved = await windowApi().knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
  stop()
  const labels = { scopes: {}, notes: { [note.id]: 'private' } }
  expect(saved).toEqual(labels)
  expect(sent).toEqual([{ type: 'knowledge/privacy', privacy: labels }, { type: 'knowledge', scopeId: 'global' }])
  expect(changed).toHaveBeenCalledOnce()
  expect(changed).toHaveBeenCalledWith('global', true)

  const { handlers } = createApi(ctx, { ...windowHost, local: false, scope: 'view' })
  expect(await handlers['knowledge.privacy']!()).toEqual(labels)
  const linked = { agents: 'all' as const, projects: 'all' as const, may: [...LINK_ACTIONS], completed: 0, givenAt: 1, givenBy: 'Test' }
  expect(linkEvent(ctx, linked, sent[0]!)).toBeUndefined()
  expect(linkEvent(ctx, linked, sent[1]!)).toEqual({ type: 'knowledge', scopeId: 'global' })
  expect(linkCall(ctx, linked, 'knowledge.privacy', []).allowed).toBe(false)
})

it('filters many notes from one read of the labels and the trusted routes', async () => {
  const api = windowApi()
  const kept = noteIn()
  const labelled = noteIn()
  await api.knowledge.setPrivacy({ kind: 'note', id: labelled.id }, 'trusted')
  const toFree = ctx.knowledge.privacyFilter('free')
  const toOwnVendor = ctx.knowledge.privacyFilter('own-vendor')
  expect([kept, labelled].filter(toFree)).toEqual([kept])
  expect([kept, labelled].filter(toOwnVendor)).toEqual([kept, labelled])

  // A filter keeps what it read; the next one sees the change.
  await api.knowledge.setPrivacy({ kind: 'note', id: kept.id }, 'private')
  await api.runtimes.setTrustedRoute('own-vendor', false)
  expect([kept, labelled].filter(toOwnVendor)).toEqual([kept, labelled])
  expect([kept, labelled].filter(ctx.knowledge.privacyFilter('own-vendor'))).toEqual([])
})

it('labels only notes and scopes that exist', async () => {
  const api = windowApi()
  const note = noteIn()
  await expect(api.knowledge.setPrivacy({ kind: 'note', id: '../notes' }, 'private')).rejects.toThrow('Invalid note id.')
  await expect(api.knowledge.setPrivacy({ kind: 'note', id: 'x'.repeat(81) }, 'private')).rejects.toThrow('Invalid note id.')
  await expect(api.knowledge.setPrivacy({ kind: 'note', id: 'not-a-note' }, 'private')).rejects.toThrow('That note is gone')
  await expect(api.knowledge.setPrivacy({ kind: 'scope', id: 'project:gone' }, 'private')).rejects.toThrow('scope no longer exists')
  await expect(api.knowledge.setPrivacy({ kind: 'scope', id: businessScope('gone') }, 'private')).rejects.toThrow('scope no longer exists')
  expect(existsSync(privacyFile)).toBe(false)

  const project = projectScope()
  const projectNote = noteIn(project)
  await api.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')
  await api.knowledge.setPrivacy({ kind: 'note', id: projectNote.id }, 'private')
  await api.knowledge.setPrivacy({ kind: 'scope', id: project }, 'trusted')
  expect(ctx.knowledge.privacy()).toEqual({ scopes: { [project]: 'trusted' }, notes: { [note.id]: 'trusted', [projectNote.id]: 'private' } })
})

it('only sends effective labels with knowledge rows requested by a linked person', async () => {
  const remote = new RemoteAccess(ctx, { dataDir, webRoot: join(root, 'web'), port: await freePort() })
  const laptop = new Context()
  const laptopDir = join(root, 'laptop')
  try {
    await remote.enable()
    await laptop.plugin(Runtimes)
    await laptop.plugin(Orgs, { dataDir: laptopDir })
    await laptop.plugin(Bots, { dataDir: laptopDir })
    await sharedData(laptop, laptopDir)
    await laptop.plugin(Projects, { dataDir: laptopDir })
    // Every frame the laptop gets, before it decides what to pass on to its own window.
    const frames: CoreEvent[] = []
    const receive = (laptop.nodes as unknown as { receive(nodeId: string, event: CoreEvent): void }).receive
    vi.spyOn(laptop.nodes as unknown as { receive(nodeId: string, event: CoreEvent): void }, 'receive')
      .mockImplementation(function (this: unknown, nodeId, event, ...rest) {
        frames.push(event)
        return receive.call(this, nodeId, event, ...rest as [])
      })
    const node = await linkComputers(laptop.nodes, remote)
    expect(remote.status().devices.find(device => device.fingerprint === laptop.nodes.self().fingerprint)?.permission)
      .toMatchObject({ agents: 'all', projects: 'all', may: [...LINK_ACTIONS] })
    await expect.poll(() => laptop.nodes.list()[0]?.state, { timeout: 8000 }).toBe('online')

    const org = ctx.orgs.defaultOrg()
    const project = projectScope(org.id)
    const note = noteIn(project)
    const global = noteIn()
    const seen = () => frames.filter(frame => frame.type === 'knowledge' && frame.scopeId === project).length
    const before = seen()
    ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
    ctx.knowledge.setPrivacy({ kind: 'scope', id: businessScope(org.id) }, 'trusted')
    // The remote computer receives a scoped refresh, never the privacy map.
    await expect.poll(seen, { timeout: 8000 }).toBeGreaterThan(before)
    expect(frames.some(frame => frame.type === 'knowledge/privacy')).toBe(false)
    await expect(laptop.nodes.call(node.id, 'knowledge.scopes', [true], AT_THE_WINDOW)).resolves.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: project, privacyLabel: 'trusted' })]),
    )
    await expect(laptop.nodes.call(node.id, 'knowledge.notes', [project, true], AT_THE_WINDOW)).resolves.toEqual(
      [expect.objectContaining({ id: note.id, privacyLabel: 'private' })],
    )
    await expect(laptop.nodes.call(node.id, 'knowledge.read', [project, note.id, true], AT_THE_WINDOW)).resolves.toMatchObject({ privacyLabel: 'private' })
    await expect(laptop.nodes.call(node.id, 'knowledge.read', [project, note.id, true], BY_ITSELF)).resolves.toEqual(ctx.knowledge.read(project, note.id))
    const listed = ctx.knowledge.notes(project)
    await expect(laptop.nodes.call(node.id, 'knowledge.notes', [project], AT_THE_WINDOW)).resolves.toEqual(listed)
    await expect(laptop.nodes.call(node.id, 'knowledge.notes', [project, true], BY_ITSELF)).resolves.toEqual(listed)
    await expect(laptop.nodes.call(node.id, 'knowledge.notes', ['global', true], AT_THE_WINDOW)).resolves.toEqual(
      [expect.objectContaining({ id: global.id, privacyLabel: 'open' })],
    )

    // An older computer that still sends them: the laptop keeps them from its own window and phones.
    const relayed = vi.fn()
    laptop.on('nodes/event', relayed)
    ;(laptop.nodes as unknown as { receive(nodeId: string, event: CoreEvent): void })
      .receive(node.id, { type: 'knowledge/privacy', privacy: { scopes: {}, notes: { [note.id]: 'private' } } })
    expect(relayed).not.toHaveBeenCalled()
  } finally {
    await remote.dispose()
    await laptop.fiber.dispose()
  }
}, 20_000)

it('gives the screens the same rule the main process uses', () => {
  const note = { id: 'n1', scopeId: 'project:p1' }
  expect(strictestLabel([])).toBe('open')
  expect(strictestLabel(['trusted', undefined, 'open'])).toBe('trusted')
  expect(noteLabel({ scopes: {}, notes: {} }, note, 'o1')).toBe('open')
  expect(noteLabel({ scopes: { [businessScope('o1')]: 'trusted' }, notes: {} }, note, 'o1')).toBe('trusted')
  expect(noteLabel({ scopes: { [businessScope('o1')]: 'trusted' }, notes: {} }, note)).toBe('open')
  expect(noteLabel({ scopes: { 'project:p1': 'trusted' }, notes: { n1: 'private' } }, note, 'o1')).toBe('private')
  expect(noteLabel({ scopes: {}, notes: {}, unreadable: true }, note)).toBe('private')
})
