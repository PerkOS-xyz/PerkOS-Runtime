import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE, type ApiHost } from '../src/main/api'
import { Bots } from '../src/main/core/bots'
import { Knowledge } from '../src/main/core/knowledge'
import { knowledgeScopeKeyRef, setKnowledgeScopePrivacy } from '../src/main/core/knowledge-keys'
import { KNOWLEDGE_PRIVACY_FILE, mergeKnowledgePrivacy } from '../src/main/core/knowledge-privacy'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Secrets, type SecretBox } from '../src/main/core/secrets'
import { sharedData } from './shared-data'

const global = { kind: 'scope', id: 'global' } as const
const ref = knowledgeScopeKeyRef('global')
const cleanup: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'perkos-knowledge-keys-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function fixture(dataDir = directory(), options: { available?: boolean; sameDisk?: boolean } = {}) {
  const ctx = new Context()
  cleanup.push(() => ctx.fiber.dispose())
  const crypt = (data: Buffer): Buffer => Buffer.from(data.map(byte => byte ^ 0x2d))
  const box: SecretBox = {
    ...(options.sameDisk ? { protection: 'same-disk' } : {}),
    available: async () => options.available ?? true,
    encrypt: async text => crypt(Buffer.from(text)),
    decrypt: async data => crypt(data).toString(),
  }
  await ctx.plugin(Secrets, { dataDir, box })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Knowledge, { dir: join(dataDir, 'knowledge') })
  return ctx
}

function windowChange(ctx: Context, confirmation?: ApiHost['confirmPrivateKnowledge'], local = true) {
  const host: ApiHost = { local, pickFolder: async () => undefined, openExternal: async () => undefined,
    ...(confirmation ? { confirmPrivateKnowledge: confirmation } : {}) }
  return createApi(ctx, host).handlers['knowledge.setPrivacy']!
}

it('creates a unique 256-bit key for a Private scope only after the desktop warning is accepted', async () => {
  const dataDir = directory()
  const ctx = await fixture(dataDir)
  const confirm = vi.fn(async (warning: string) => {
    expect(warning).toContain('only in PerkOS Runtime')
    expect(ctx.secrets.has(ref)).toBe(false)
    expect(ctx.knowledge.privacy().scopes.global).toBeUndefined()
    return true
  })
  await windowChange(ctx, confirm)(global, 'private')
  const first = await ctx.secrets.get(ref)
  expect(first).toBeDefined()
  const record = JSON.parse(first!)
  expect(Buffer.from(record.key, 'base64')).toHaveLength(32)
  expect(record.files).toBe('plaintext')
  expect(readFileSync(join(dataDir, 'secrets.json'), 'utf8')).not.toContain(record.key)
  expect(ctx.knowledge.privacy().scopes.global).toBe('private')
  expect(confirm).toHaveBeenCalledOnce()

  const project = ctx.projects.create({ name: 'Another scope', orgId: ctx.orgs.defaultOrg().id })
  const scope = `project:${project.id}`
  const accept = async () => true
  await windowChange(ctx, accept)({ kind: 'scope', id: scope }, 'private')
  await windowChange(ctx, accept)(global, 'private')
  const second = JSON.parse((await ctx.secrets.get(knowledgeScopeKeyRef(scope)))!)
  expect(Buffer.from(second.key, 'base64')).toHaveLength(32)
  expect(second.key).not.toBe(record.key)
  expect(await ctx.secrets.get(ref)).toBe(first)
})

it('refuses a Private scope when no system keychain exists or the request comes from a paired device', async () => {
  const ctx = await fixture(undefined, { available: false })
  const confirm = vi.fn(async () => true)
  await expect(windowChange(ctx, confirm)(global, 'private')).rejects.toThrow('no system keychain')
  expect(() => windowChange(ctx, confirm, false)(global, 'private')).toThrow(NOT_FROM_A_DEVICE)
  expect(confirm).not.toHaveBeenCalled()
  expect(ctx.knowledge.privacy().scopes.global).toBeUndefined()
  expect(ctx.secrets.has(ref)).toBe(false)
})

it('requires desktop confirmation capability and leaves labels and keys unchanged if the person cancels', async () => {
  const ctx = await fixture()
  const confirm = vi.fn(async () => false)
  await expect(windowChange(ctx)(global, 'private')).rejects.toThrow('PerkOS Runtime window')
  await windowChange(ctx, confirm)(global, 'private')
  expect(confirm).toHaveBeenCalledOnce()
  expect(ctx.knowledge.privacy().scopes.global).toBeUndefined()
  expect(ctx.secrets.has(ref)).toBe(false)
})

it('requires the local console warning to be acknowledged before using a same-disk wrapping key', async () => {
  const ctx = await fixture(undefined, { sameDisk: true })
  const blocked = vi.fn(async () => true)
  await expect(windowChange(ctx, blocked)(global, 'private')).rejects.toThrow('no system keychain')
  expect(blocked).not.toHaveBeenCalled()

  const confirm = vi.fn((warning: string) => {
    expect(warning).toContain('same disk as the knowledge files')
    expect(ctx.secrets.has(ref)).toBe(false)
    return false
  })
  await setKnowledgeScopePrivacy(ctx, 'global', 'private', { surface: 'serve', confirm })
  expect(confirm).toHaveBeenCalledOnce()
  expect(ctx.knowledge.privacy().scopes.global).toBeUndefined()
  expect(ctx.secrets.has(ref)).toBe(false)
  await setKnowledgeScopePrivacy(ctx, 'global', 'private', { surface: 'serve', confirm: () => true })
  expect(ctx.knowledge.privacy().scopes.global).toBe('private')
  expect(ctx.secrets.has(ref)).toBe(true)
})

it('does not provision keys for synced labels, inherited scope labels, or individual notes', async () => {
  const dataDir = directory()
  const ctx = await fixture(dataDir)
  const org = ctx.orgs.defaultOrg().id
  const project = ctx.projects.create({ name: 'Test scope', orgId: org })
  const scope = `project:${project.id}`
  expect(mergeKnowledgePrivacy(dataDir, 'global', 'private', []).updated?.scopes.global).toBe('private')
  expect(ctx.secrets.has(ref)).toBe(false)
  await windowChange(ctx, async () => true)({ kind: 'scope', id: `business:${org}` }, 'private')
  const note = ctx.knowledge.write(scope, { title: 'A note', body: 'A test note.' })
  await windowChange(ctx)({ kind: 'note', id: note.id }, 'private')
  expect(ctx.knowledge.readableBy(note, 'free')).toBe(false)
  expect(ctx.secrets.has(knowledgeScopeKeyRef(scope))).toBe(false)
  expect(ctx.secrets.has(knowledgeScopeKeyRef(note.id))).toBe(false)
})

it('retires the key after the plaintext record is restored on restart and the privacy label is saved', async () => {
  const dataDir = directory()
  const ctx = await fixture(dataDir)
  await windowChange(ctx, async () => true)(global, 'private')
  const key = await ctx.secrets.get(ref)
  await ctx.fiber.dispose()

  const restarted = await fixture(dataDir)
  expect(await restarted.secrets.get(ref)).toBe(key)
  const deleteKey = restarted.secrets.delete.bind(restarted.secrets)
  vi.spyOn(restarted.secrets, 'delete').mockImplementation(name => {
    expect(restarted.knowledge.privacy().scopes.global).toBe('open')
    deleteKey(name)
  })
  await windowChange(restarted)(global, 'open')
  expect(restarted.secrets.has(ref)).toBe(false)
})

it.each(['protected', 'unknown'] as const)('retains the key and privacy when file state is %s', async files => {
  const ctx = await fixture()
  await windowChange(ctx, async () => true)(global, 'private')
  const value = JSON.parse((await ctx.secrets.get(ref))!)
  await ctx.secrets.set(ref, JSON.stringify({ ...value, files }))
  const previous = await ctx.secrets.get(ref)
  await expect(windowChange(ctx)(global, 'open')).rejects.toThrow('key was kept')
  expect(ctx.knowledge.privacy().scopes.global).toBe('private')
  expect(await ctx.secrets.get(ref)).toBe(previous)
})

it('does not provision a nonexistent scope or overwrite changes while approval is pending', async () => {
  const ctx = await fixture()
  let accept!: (value: boolean) => void
  const answer = new Promise<boolean>(resolve => { accept = resolve })
  const confirm = vi.fn(() => answer)
  const set = windowChange(ctx, confirm)
  expect(() => set({ kind: 'scope', id: 'project:gone' }, 'private')).toThrow('scope no longer exists')
  const enabling = set(global, 'private')
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce())
  expect(() => set(global, 'open')).toThrow('already in progress')
  expect(ctx.secrets.has(ref)).toBe(false)
  accept(true)
  await enabling
  expect(ctx.secrets.has(ref)).toBe(true)
})

it('removes a new unused key if saving the label fails before commit', async () => {
  const dataDir = directory()
  const ctx = await fixture(dataDir)
  mkdirSync(join(dataDir, KNOWLEDGE_PRIVACY_FILE + '.tmp'))
  await expect(windowChange(ctx, async () => true)(global, 'private')).rejects.toThrow()
  expect(ctx.knowledge.privacy().scopes.global).toBeUndefined()
  expect(ctx.secrets.has(ref)).toBe(false)
})
