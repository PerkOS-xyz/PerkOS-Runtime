import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { createApi, NOT_FROM_A_DEVICE, type ApiHost } from '../src/main/api'
import { connectBridge } from '../src/main/bridge'
import { Bots } from '../src/main/core/bots'
import { Knowledge } from '../src/main/core/knowledge'
import { isEncryptedNote } from '../src/main/core/knowledge-crypto'
import { knowledgeScopeKeyRef, PRIVATE_EXIT_WARNING, setKnowledgeScopePrivacy } from '../src/main/core/knowledge-keys'
import { KNOWLEDGE_PRIVACY_FILE, mergeKnowledgePrivacy } from '../src/main/core/knowledge-privacy'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { Secrets, type SecretBox } from '../src/main/core/secrets'
import { knowledgePrivacyConsole, parseCommand } from '../src/server/console'
import { sharedData } from './shared-data'

const global = { kind: 'scope', id: 'global' } as const
const ref = knowledgeScopeKeyRef('global')
const cleanup: Array<() => void | Promise<void>> = []
const { windowHandlers, showMessageBox } = vi.hoisted(() => ({
  windowHandlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
  showMessageBox: vi.fn(),
}))
vi.mock('electron', () => ({
  dialog: { showMessageBox },
  ipcMain: {
    handle: (name: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => windowHandlers.set(name, handler),
    removeHandler: (name: string) => windowHandlers.delete(name),
  },
}))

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
  expect(record.files).toBe('protected')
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

  const note = ctx.knowledge.write('global', { title: 'Console fixture', body: 'Keep this note private.' })
  const path = join(ctx.knowledge.dir, note.path)
  const plain = readFileSync(path, 'utf8')
  const session = knowledgePrivacyConsole((scope, label, confirm) => setKnowledgeScopePrivacy(ctx, scope, label, { surface: 'serve', confirm }))
  const lines: string[] = []
  const run = async (args: string) => {
    const command = parseCommand('knowledge-privacy global ' + args)
    if (command.name !== 'knowledge-privacy') throw new Error('Invalid test command.')
    await session(command, line => lines.push(line))
  }
  await run('private')
  await run('private confirm')
  expect(ctx.knowledge.privacy().scopes.global).toBe('private')
  expect(ctx.secrets.has(ref)).toBe(true)
  await run('open confirm')
  await run('open')
  expect(lines.at(-1)).toBe('Type knowledge-privacy global open confirm to continue.')
  expect(readFileSync(path, 'utf8')).not.toContain('Keep this note private.')
  expect(ctx.knowledge.privacy().scopes.global).toBe('private')
  await run('open confirm')
  expect(readFileSync(path, 'utf8')).toBe(plain)
  expect(ctx.secrets.has(ref)).toBe(false)
})

it('migrates a business project with its own key while keeping its explicit label and note labels separate', async () => {
  const dataDir = directory()
  const ctx = await fixture(dataDir)
  const org = ctx.orgs.defaultOrg().id
  const project = ctx.projects.create({ name: 'Test scope', orgId: org })
  const scope = `project:${project.id}`
  expect(mergeKnowledgePrivacy(dataDir, 'global', 'private', []).updated?.scopes.global).toBe('private')
  expect(ctx.secrets.has(ref)).toBe(false)
  const note = ctx.knowledge.write(scope, { title: 'A note', body: 'A test note.' })
  const path = join(ctx.knowledge.dir, note.path)
  const business = { kind: 'scope', id: `business:${org}` }
  const change = windowChange(ctx, async () => true)
  expect(isEncryptedNote(readFileSync(path, 'utf8'))).toBe(false)
  await change(business, 'private')
  expect(isEncryptedNote(readFileSync(path, 'utf8'))).toBe(true)
  expect(ctx.knowledge.privacy().scopes[scope]).toBeUndefined()
  expect(ctx.knowledge.read(scope, note.id).body).toBe('A test note.\n')
  const projectKey = JSON.parse((await ctx.secrets.get(knowledgeScopeKeyRef(scope)))!).key
  expect(projectKey).not.toBe(JSON.parse((await ctx.secrets.get(knowledgeScopeKeyRef(business.id)))!).key)
  const added = `project:${ctx.projects.create({ name: 'Added later', orgId: org }).id}`
  await vi.waitFor(async () => {
    const record = await ctx.secrets.get(knowledgeScopeKeyRef(added))
    expect(record && JSON.parse(record).files).toBe('protected')
  })
  const later = ctx.knowledge.write(added, { title: 'New project', body: 'Also protected.' })
  expect(isEncryptedNote(readFileSync(join(ctx.knowledge.dir, later.path), 'utf8'))).toBe(true)
  await windowChange(ctx)({ kind: 'note', id: note.id }, 'private')
  expect(ctx.knowledge.readableBy(note, 'free')).toBe(false)
  expect(ctx.secrets.has(knowledgeScopeKeyRef(note.id))).toBe(false)
  await change(business, 'open')
  expect(readFileSync(path, 'utf8')).toContain('A test note.')
  expect(ctx.secrets.has(knowledgeScopeKeyRef(scope))).toBe(false)
})

it('keeps business Private inactive when an inherited project cannot be encrypted', async () => {
  const ctx = await fixture()
  const orgId = ctx.orgs.defaultOrg().id
  const scope = `project:${ctx.projects.create({ name: 'Plain project fixture', orgId }).id}`
  const note = ctx.knowledge.write(scope, { title: 'Draft', body: 'Still Open.' })
  const business = { kind: 'scope', id: `business:${orgId}` }
  const save = ctx.secrets.set.bind(ctx.secrets)
  const keychain = vi.spyOn(ctx.secrets, 'set').mockImplementation(async (name, value) => {
    if (name === knowledgeScopeKeyRef(scope)) throw new Error('Project key could not be saved.')
    await save(name, value)
  })
  const enable = () => windowChange(ctx, async () => true)(business, 'private')
  await expect(enable()).rejects.toThrow('Project key could not be saved.')
  expect(ctx.knowledge.privacy().scopes).toEqual({})
  expect(ctx.secrets.has(knowledgeScopeKeyRef(scope))).toBe(false)
  const path = join(ctx.knowledge.dir, note.path)
  expect(readFileSync(path, 'utf8')).toContain('Still Open.')
  keychain.mockRestore()
  await enable()
  expect(ctx.knowledge.privacy().scopes[business.id]).toBe('private')
  expect(isEncryptedNote(readFileSync(path, 'utf8'))).toBe(true)
})

it('asks in the desktop window before restoring plaintext and retires the key after saving the label', async () => {
  const dataDir = directory()
  const ctx = await fixture(dataDir)
  const note = ctx.knowledge.write('global', { title: 'Local fixture', body: 'Keep this body private.' })
  const path = join(ctx.knowledge.dir, note.path)
  const plain = readFileSync(path, 'utf8')
  await windowChange(ctx, async () => true)(global, 'private')
  const key = await ctx.secrets.get(ref)
  await ctx.fiber.dispose()

  const restarted = await fixture(dataDir)
  expect(await restarted.secrets.get(ref)).toBe(key)
  expect(restarted.knowledge.read('global', note.id).body).toBe('Keep this body private.\n')
  const deleteKey = restarted.secrets.delete.bind(restarted.secrets)
  vi.spyOn(restarted.secrets, 'delete').mockImplementation(name => {
    expect(restarted.knowledge.privacy().scopes.global).toBe('open')
    expect(readFileSync(path, 'utf8')).toBe(plain)
    deleteKey(name)
  })
  const window = { isDestroyed: () => false, webContents: { send: vi.fn() } } as unknown as BrowserWindow
  cleanup.push(connectBridge(restarted, window))
  const change = windowHandlers.get('perkos:knowledge.setPrivacy')!
  showMessageBox.mockResolvedValueOnce({ response: 0 }).mockResolvedValueOnce({ response: 1 })
  await change({}, global, 'open')
  expect(showMessageBox).toHaveBeenLastCalledWith(window, expect.objectContaining({
    message: 'Turn off Private for this knowledge scope?', detail: PRIVATE_EXIT_WARNING,
    buttons: ['Cancel', 'Turn Off Private'], defaultId: 0, cancelId: 0,
  }))
  expect(readFileSync(path, 'utf8')).not.toContain('Keep this body private.')
  expect(restarted.secrets.has(ref)).toBe(true)
  expect(restarted.knowledge.privacy().scopes.global).toBe('private')
  await change({}, global, 'open')
  expect(restarted.secrets.has(ref)).toBe(false)
})

it('retains the key and privacy when the stored file state is unreadable', async () => {
  const ctx = await fixture()
  await windowChange(ctx, async () => true)(global, 'private')
  const value = JSON.parse((await ctx.secrets.get(ref))!)
  await ctx.secrets.set(ref, JSON.stringify({ ...value, files: 'unknown' }))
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
