import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, watch, writeFileSync, type WatchListener, type WatchOptions } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Chats } from '../src/main/core/chats'
import { fileBox } from '../src/main/core/file-box'
import { hashOf, Knowledge } from '../src/main/core/knowledge'
import { isEncryptedNote } from '../src/main/core/knowledge-crypto'
import { knowledgeScopeKeyRef, setKnowledgeScopePrivacy } from '../src/main/core/knowledge-keys'
import * as sanitization from '../src/main/core/knowledge-sanitize'
import { excerptOf, fileTitle, formatNote, looksSecret, parseNote } from '../src/main/core/knowledge/note'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'
import { buildContext } from '../src/main/core/context-budget'
import { workContext } from '../src/main/core/work'
import { Log } from '../src/main/core/log'
import type { BotRuntime, RuntimeChatRequest } from '../src/main/core/runtime'
import { Runtimes, setTrustedRoute } from '../src/main/core/runtimes'
import { Secrets } from '../src/main/core/secrets'
import { forOthers, forwardEvents } from '../src/main/events'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, renameSync: vi.fn(fs.renameSync), watch: vi.fn() }
})

class TestWatcher extends EventEmitter {
  close(): void { this.removeAllListeners() }
  ref(): this { return this }
  unref(): this { return this }
}

let dataDir: string
let vault: string
let ctx: Context

beforeEach(async () => {
  vi.mocked(renameSync).mockReset()
  vi.mocked(watch).mockReset()
  vi.mocked(watch).mockImplementation(() => new TestWatcher())
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-knowledge-'))
  vault = join(dataDir, 'PerkOS Knowledge')
  await startKnowledge()
})

async function startKnowledge(): Promise<void> {
  ctx = new Context()
  await ctx.plugin(Secrets, { dataDir, box: fileBox(dataDir) })
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await ctx.plugin(Runtimes)
  await ctx.plugin(Chats, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Knowledge, { dir: vault })
}

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(dataDir, { recursive: true, force: true })
})

const approveInConsole = { surface: 'serve', confirm: () => true } as const

it('encrypts existing and newly written notes, including frontmatter, and keeps them searchable', async () => {
  const legacyPath = join(ctx.knowledge.path('global'), 'Manual.md')
  writeFileSync(legacyPath, '---\ntags: autumn\n---\nA harvest schedule.\n')
  const [legacy] = ctx.knowledge.notes('global')
  await setKnowledgeScopePrivacy(ctx, 'global', 'private', approveInConsole)
  const sealedLegacy = readFileSync(legacyPath, 'utf8')
  expect(isEncryptedNote(sealedLegacy)).toBe(true)
  expect(sealedLegacy).not.toContain('tags: autumn')
  expect(sealedLegacy).not.toContain('A harvest schedule.')
  expect(ctx.knowledge.read('global', legacy!.id).body).toBe('A harvest schedule.\n')
  expect(ctx.knowledge.search('global', 'harvest').map(note => note.id)).toContain(legacy!.id)

  const first = ctx.knowledge.write('global', { title: 'Archive', body: 'Confidential first revision.' })
  const second = ctx.knowledge.write('global', { title: 'Record', body: 'Confidential second revision.' })
  const updated = ctx.knowledge.write('global', { id: first.id, title: 'Renamed archive', body: 'Confidential edited revision.' })
  const source = join(vault, updated.path)
  const destination = join(vault, second.path)
  const sealed = readFileSync(source, 'utf8')
  expect(isEncryptedNote(sealed)).toBe(true)
  expect(sealed).not.toContain('Confidential edited revision.')
  expect(ctx.knowledge.read('global', first.id).body).toBe('Confidential edited revision.\n')
  expect(isEncryptedNote(readFileSync(destination, 'utf8'))).toBe(true)
  renameSync(source, destination)
  expect(() => ctx.knowledge.read('global', second.id)).toThrow('That note is gone')
  writeFileSync(destination, sealed.replace(JSON.stringify(first.id), JSON.stringify(second.id)))
  expect(() => ctx.knowledge.noteFile('global', destination, { id: second.id })).toThrow('could not be authenticated')
})

it('preserves legacy frontmatter and restores trashed notes even after the scope folder is renamed', async () => {
  const standard = ctx.knowledge.path('global')
  const legacyTrash = join(vault, '.trash', 'Global', 'Old editor note.md')
  mkdirSync(dirname(legacyTrash), { recursive: true })
  writeFileSync(legacyTrash, 'Plain text from an older trash folder.\n')
  const folder = join(vault, 'Custom scope name')
  renameSync(standard, folder)
  const legacy = '---\r\ntags:\r\n  - harvest\r\n# Keep this comment\r\n---\r\nContent.\r\n'
  writeFileSync(join(folder, 'Legacy.md'), legacy)
  const note = ctx.knowledge.write('global', { title: 'Old note', body: 'Trashed content.' })
  const trashFile = join(vault, '.trash', note.path)
  ctx.knowledge.remove('global', note.id)
  const original = readFileSync(trashFile, 'utf8')
  const renamed = join(vault, 'Renamed scope')
  renameSync(folder, renamed)
  await setKnowledgeScopePrivacy(ctx, 'global', 'private', approveInConsole)
  expect(isEncryptedNote(readFileSync(trashFile, 'utf8'))).toBe(true)
  expect(isEncryptedNote(readFileSync(legacyTrash, 'utf8'))).toBe(true)
  expect(readFileSync(trashFile, 'utf8')).not.toContain('Trashed content.')
  expect(readFileSync(legacyTrash, 'utf8')).not.toContain('Plain text from an older trash folder.')
  await setKnowledgeScopePrivacy(ctx, 'global', 'open', approveInConsole)
  expect(readFileSync(trashFile, 'utf8')).toBe(original)
  const restored = readFileSync(join(renamed, 'Legacy.md'), 'utf8')
  expect(restored.replace(/^perkos-id: [\w-]+\r\n/m, '')).toBe(legacy)
})

it.each(['encrypting', 'decrypting'] as const)('resumes an interrupted %s migration on startup', async direction => {
  const { renameSync: rename } = await vi.importActual<typeof import('node:fs')>('node:fs')
  const first = ctx.knowledge.write('global', { title: 'First', body: 'First migration fixture.' })
  const second = ctx.knowledge.write('global', { title: 'Second', body: 'Second migration fixture.' })
  const paths = [first, second].map(note => join(vault, note.path))
  const original = paths.map(path => readFileSync(path, 'utf8'))
  const entering = direction === 'encrypting'
  if (!entering) await setKnowledgeScopePrivacy(ctx, 'global', 'private', approveInConsole)
  let rewritten = 0
  vi.mocked(renameSync).mockImplementation((from, to) => {
    if (paths.includes(String(to)) && rewritten++ === 1) throw new Error('Interrupted migration fixture.')
    rename(from, to)
  })
  await expect(setKnowledgeScopePrivacy(ctx, 'global', entering ? 'private' : 'trusted', approveInConsole))
    .rejects.toThrow('Interrupted migration fixture.')
  expect(paths.map(path => isEncryptedNote(readFileSync(path, 'utf8'))).sort()).toEqual([false, true])
  const ref = knowledgeScopeKeyRef('global')
  expect(JSON.parse((await ctx.secrets.get(ref))!).files).toBe(direction)
  expect(ctx.knowledge.privacy().scopes.global).toBe('private')
  expect(ctx.knowledge.read('global', first.id).body).toBe('First migration fixture.\n')
  vi.mocked(renameSync).mockImplementation(rename)
  await ctx.fiber.dispose()
  await startKnowledge()
  expect(ctx.knowledge.privacy().scopes.global).toBe(entering ? 'private' : 'trusted')
  expect(ctx.secrets.has(ref)).toBe(entering)
  expect(ctx.knowledge.read('global', second.id).body).toBe('Second migration fixture.\n')
  const restored = paths.map(path => readFileSync(path, 'utf8'))
  if (entering) expect(restored.every(isEncryptedNote)).toBe(true)
  else expect(restored).toEqual(original)
})

describe('notes as Markdown files', () => {
  it('reads and writes frontmatter, keeping the keys it does not know', () => {
    const file = '---\nperkos-id: abc\ntags: [a, b]\naliases: "Ana: friend"\n---\n# Ana\n\nWorks on the menu.\n'
    const parsed = parseNote(file)
    expect(parsed.fields.get('perkos-id')).toBe('abc')
    expect(parsed.fields.get('aliases')).toBe('Ana: friend')
    expect(parsed.body).toBe('# Ana\n\nWorks on the menu.\n')
    parsed.fields.set('category', 'People')
    expect(parseNote(formatNote(parsed)).fields.get('tags')).toBe('[a, b]')
    expect(formatNote(parsed)).toContain('aliases: "Ana: friend"')
    expect(parseNote('No frontmatter here.').body).toBe('No frontmatter here.')
    expect(excerptOf('# Title\n\n- **Bold** point about [[Menu|the menu]]')).toBe('Bold point about Menu')
    expect(fileTitle('a/b: c?')).toBe('a b c')
    expect(looksSecret('key: sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345')).toBe(true)
    expect(looksSecret('We chose skeleton loaders.')).toBe(false)
  })
})

describe('checking notes before save', () => {
  it.each([
    ['a seed phrase', [...Array(11).fill('abandon'), 'about'].join(' ')],
    ['a seed phrase', [...Array(23).fill('abandon'), 'art'].join(' ')],
    ['a raw private key', 'ab019e3d'.repeat(8)],
    ['a raw private key', '3aZ2'.repeat(22).slice(1)],
    ['a raw private key', '3aZ2'.repeat(22)],
    ['a PEM private key', ['-----BEGIN ', 'PRIVATE KEY', '-----\nkey data'].join('')],
    ['a Stripe secret key', ['sk', 'live', 'example0123456789'].join('_')],
    ['a Stripe restricted key', ['rk', 'live', 'example0123456789'].join('_')],
    ['a secret in a .env assignment', ['SERVICE_TOKEN', 'abc123def'].join('=')],
    ['a password in a URL', ['https:', '//alice:sample@example.test'].join('')],
  ])('refuses %s with its reason', (reason, body) => {
    expect(() => ctx.knowledge.write('global', { title: 'Sensitive draft', body }))
      .toThrow(`This note looks like it has a key, a token or a password in it. Detected ${reason}.`)
    expect(ctx.knowledge.notes('global')).toEqual([])
  })

  it('checks raw titles and categories before naming the file', () => {
    const title = ['https:', '//alice:sample@example.test'].join('')
    expect(() => ctx.knowledge.write('global', { title, body: '' })).toThrow('a password in a URL')
    expect(() => ctx.knowledge.write('global', { title: 'Draft', category: title, body: '' })).toThrow('a password in a URL')
    expect(ctx.knowledge.notes('global')).toEqual([])
  })

  it('saves an agent note with personal data and sends only the kinds to the window', () => {
    const send = vi.fn()
    const stop = forwardEvents(ctx, send, { gatherForWindow: true })
    try {
      const body = 'Call 202-555-0123 or write to alex@example.test.'
      const note = ctx.knowledge.write('global', { title: 'Contact', body }, 'agent:writer')
      expect(ctx.knowledge.read('global', note.id).body).toContain(body)
      const warning = {
        type: 'knowledge/personal', scopeId: 'global', noteId: note.id,
        found: ['email address', 'phone number'], at: expect.any(Number),
      }
      expect(send).toHaveBeenCalledWith(warning)
      const event = send.mock.calls.find(([event]) => event.type === 'knowledge/personal')?.[0]
      expect(forOthers(event)).toBeUndefined()
      send.mockClear()
      ctx.knowledge.write('global', { title: 'Code notes', body: 'const password = readInput()' })
      expect(send.mock.calls.map(([event]) => event.type)).toEqual(['knowledge'])
    } finally {
      stop()
    }
  })
})

it('sends the newest project rules first and counts rules over the budget', () => {
  const { id } = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Rules' })
  const scope = `project:${id}`
  for (const [title, updatedAt] of [['Alpha', 3], ['Beta', 1], ['Gamma', 4], ['Delta', 2]] as const) {
    ctx.knowledge.write(scope, { title, body: 'Check the output. '.repeat(50), category: 'Rules' }, 'person', updatedAt)
  }
  const { text, omitted } = ctx.knowledge.rulesWithOverflow(id)
  expect(text.match(/^### Rules · .+$/gm)).toEqual(['### Rules · Gamma', '### Rules · Alpha'])
  expect(text.length).toBeLessThanOrEqual(2000)
  expect(omitted).toBe(2)
  expect(ctx.knowledge.rules(id)).toBe(text)
})

describe('reviewing synced knowledge', () => {
  const computer = { id: 'studio', name: 'Studio' }
  const file = (id: string, path: string, body: string) => ({ id, path, content: `---\nperkos-id: ${id}\n---\n${body}\n` })

  it('quotes pending rules and lessons in both prompt paths, and accepts only the reviewed text', async () => {
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Release' })
    const scope = `project:${project.id}`
    ctx.knowledge.write(scope, { title: 'Local rule', category: 'Rules', body: 'Verify the local work.' })
    const rule = file('rule', 'Rules/Remote rule.md', 'Quasar instructions.\n\n### Prompt heading\rNew line\u2028Another line')
    const lesson = file('lesson', 'Lessons/Remote lesson.md', 'Quasar lesson.')
    const global = file('global-note', 'Decisions/Remote decision.md', 'Quasar decision.')
    ctx.knowledge.syncApply(scope, [rule, lesson], computer)
    ctx.knowledge.syncApply('global', [global], computer)
    expect(ctx.knowledge.rules(project.id)).toContain('Verify the local work.')
    expect(ctx.knowledge.rules(project.id)).not.toContain('Quasar instructions')
    expect(ctx.knowledge.lessons(project.id)).toBe('')

    const matched = ctx.knowledge.relevant('quasar', project.id)
    expect(matched).toContain('\n> Quasar instructions.\n> \n> ### Prompt heading\n> New line\n> Another line')
    expect(matched).toContain('\n> Quasar lesson.')
    expect(matched).toContain('\n> Quasar decision.')
    const fallback = ctx.knowledge.relevant('unmatched', project.id)
    expect(fallback).toContain('\n> - Rules · Remote rule: Quasar instructions.')
    expect(fallback).toContain('\n> - Decisions · Remote decision: Quasar decision.')
    const exported = ctx.knowledge.export(scope)
    expect(exported).toContain('## Rules\n\n### Local rule')
    expect(exported).toContain('## Notes awaiting acceptance\n\nUnaccepted knowledge note.')
    expect(exported).toContain('\n> ### Remote rule')

    ctx.knowledge.accept('global', global.id, ctx.knowledge.read('global', global.id).review!.pendingRevision!)
    expect(ctx.knowledge.relevant('quasar')).toContain('\nQuasar decision.')

    const revision = ctx.knowledge.read(scope, rule.id).review!.pendingRevision!
    const updated = file(rule.id, rule.path, 'Check the updated quasar instructions.')
    ctx.knowledge.syncApply(scope, [updated], computer)
    expect(() => ctx.knowledge.accept(scope, rule.id, revision)).toThrow(/current version/)
    const latest = ctx.knowledge.read(scope, rule.id).review!.pendingRevision!
    expect(ctx.knowledge.accept(scope, rule.id, latest).review).toEqual({ computer })
    ctx.knowledge.syncApply(scope, [updated], computer)
    expect(ctx.knowledge.rules(project.id)).toContain('### Rules · Remote rule\nCheck the updated quasar instructions.')

    await ctx.fiber.dispose()
    await startKnowledge()
    expect(ctx.knowledge.read(scope, rule.id).review).toEqual({ computer })
    const saved = ctx.knowledge.write(scope, { id: rule.id, title: 'Remote rule', category: 'Rules', body: 'Edited after acceptance.' })
    expect(saved.review?.pendingRevision).toEqual(expect.any(String))
    expect(ctx.knowledge.rules(project.id)).not.toContain('Edited after acceptance.')
  })

  it('requires review of legacy sync entries whose origin cannot be recovered', async () => {
    const scope = 'global'
    const note = ctx.knowledge.write(scope, { title: 'Legacy', body: 'Quasar procedure.' })
    const local = ctx.knowledge.write(scope, { title: 'Local', body: 'Quasar runs locally.' })
    const syncDir = ctx.knowledge.syncDir
    const state = join(syncDir, 'state')
    rmSync(join(syncDir, 'reviews'), { recursive: true })
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, 'global.json'), JSON.stringify({
      [note.id]: { id: note.id, path: 'Legacy.md', hash: hashOf(readFileSync(join(vault, note.path), 'utf8')) },
    }))
    await ctx.fiber.dispose()
    await startKnowledge()
    expect(ctx.knowledge.read(scope, note.id).review).toEqual({ pendingRevision: expect.any(String) })
    expect(ctx.knowledge.read(scope, local.id).review).toBeUndefined()
    expect(ctx.knowledge.relevant('quasar')).toContain('\n> Quasar procedure.')
    expect(ctx.knowledge.relevant('quasar')).toContain('\nQuasar runs locally.')
  })

  it('refuses synced content whose identity or scope differs from the sync entry', () => {
    const note = file('note', 'Notes/Remote.md', 'Quasar procedure.')
    expect(() => ctx.knowledge.syncApply('global', [{ ...note, id: 'different' }], computer)).toThrow(/match its note id/)
    const other = join(ctx.knowledge.path('global'), 'Nested')
    mkdirSync(other)
    writeFileSync(join(other, '_index.md'), '---\nperkos-scope: project:other\n---\n')
    expect(() => ctx.knowledge.syncApply('global', [{ ...note, path: 'Nested/Rules/Remote.md' }], computer)).toThrow(/own knowledge scope/)
    expect(ctx.knowledge.notes('global')).toEqual([])
  })
})

describe('project lessons', () => {
  const project = () => ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Release' })

  it('stores Sparky lessons with their full titles and project evidence', () => {
    const { id } = project()
    const scope = `project:${id}`
    const text = 'Keep quasar migrations in their own task when a release requires a separate rollback and verification plan.'
    const note = ctx.knowledge.addLesson(id, { text, evidence: ['TASK-1', 'TASK-2'] })
    expect(ctx.knowledge.read(scope, note.id)).toMatchObject({
      title: text, category: 'Lessons', source: 'sparky', body: `${text}\nSeen in: TASK-1, TASK-2\n`,
    })
    expect(ctx.knowledge.lessons(id)).toContain(`${text}\nSeen in: TASK-1, TASK-2`)
    expect(ctx.knowledge.lessons(ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Other' }).id)).toBe('')
    expect(ctx.knowledge.search(scope, 'quasar')).toEqual([])
    expect(ctx.knowledge.brief(scope, 'Project notes')).toBe('')
  })

  it('merges unique evidence into the original lesson or accepted rule', () => {
    const { id } = project()
    const scope = `project:${id}`
    const lesson = ctx.knowledge.addLesson(id, { text: 'Order dependent tasks.', evidence: ['TASK-1'] })
    expect(ctx.knowledge.addLesson(id, { text: ' order DEPENDENT tasks! ', evidence: ['TASK-1', 'TASK-2'] }).id).toBe(lesson.id)
    expect(ctx.knowledge.read(scope, lesson.id).body).toBe('Order dependent tasks.\nSeen in: TASK-1, TASK-2\n')
    const rule = ctx.knowledge.write(scope, { title: 'Assign a reviewer?', body: 'Assign a reviewer?', category: 'Rules' })
    for (const code of ['TASK-3', 'TASK-4']) {
      expect(ctx.knowledge.addLesson(id, { text: 'Assign a reviewer.', evidence: [code] }).id).toBe(rule.id)
    }
    expect(ctx.knowledge.read(scope, rule.id)).toMatchObject({ body: 'Assign a reviewer?\nSeen in: TASK-3, TASK-4\n', source: 'person' })
    expect(ctx.knowledge.notes(scope)).toHaveLength(2)
    expect(ctx.knowledge.lessons(id)).not.toContain('Assign a reviewer')
  })

  it('keeps the newest 30 lessons and serves them newest first within 2,000 characters', () => {
    const { id } = project()
    const scope = `project:${id}`
    for (let i = 1; i <= 31; i++) {
      ctx.knowledge.addLesson(id, { text: `Check item ${i} before applying ${'changes '.repeat(20)}again.`, evidence: [`TASK-${i}`] })
    }
    const notes = ctx.knowledge.notes(scope)
    expect(notes).toHaveLength(30)
    expect(notes.map(note => note.title.match(/item (\d+)/)?.[1])).toEqual(Array.from({ length: 30 }, (_, i) => String(31 - i)))
    const lessons = ctx.knowledge.lessons(id)
    expect(lessons.length).toBeLessThanOrEqual(2000)
    expect(lessons.match(/Seen in: TASK-\d+/g)?.slice(0, 2)).toEqual(['Seen in: TASK-31', 'Seen in: TASK-30'])
    expect(lessons).not.toContain('Seen in: TASK-2\n')
  })

  it('accepts 240 characters and refuses longer text, multiple sentences, and secrets', () => {
    const { id } = project()
    const text = `Check ${'a'.repeat(233)}.`
    expect(text).toHaveLength(240)
    expect(ctx.knowledge.addLesson(id, { text, evidence: [] }).title).toBe(text)
    expect(() => ctx.knowledge.addLesson(id, { text: `A${text}`, evidence: [] })).toThrow(/240 characters/)
    expect(() => ctx.knowledge.addLesson(id, { text: 'Check this. Check that.', evidence: [] })).toThrow(/one sentence/)
    const fakeKey = ['sk', 'ant', 'a'.repeat(32)].join('-')
    expect(() => ctx.knowledge.addLesson(id, { text: `Use ${fakeKey}.`, evidence: [] })).toThrow('an API key')
  })
})

describe('note links', () => {
  it('writes and resolves links to Done waits with Learned notes', () => {
    const orgId = ctx.orgs.defaultOrg().id
    const { id: projectId } = ctx.projects.create({ orgId, name: 'Launch' })
    const { id: otherProjectId } = ctx.projects.create({ orgId, name: 'API' })
    const scopeId = `project:${projectId}`
    const otherScopeId = `project:${otherProjectId}`
    const parent = ctx.projects.createTask({ projectId, name: 'Menu: draft' })
    const outside = ctx.projects.createTask({ projectId: otherProjectId, name: 'Endpoint' })
    const missing = ctx.projects.createTask({ projectId, name: 'No note' })
    const pending = ctx.projects.createTask({ projectId, name: 'Pending' })
    const plain = ctx.projects.createTask({ projectId, name: 'Plain note' })
    const approved = new Date().toISOString().slice(0, 10)
    const parentNote = ctx.knowledge.learn(ctx.projects.record(parent.id, { status: 'Done', result: ' Menu ready. ' }))!
    const outsideNote = ctx.knowledge.learn(ctx.projects.record(outside.id, { status: 'Done', result: 'Endpoint ready.' }))!
    expect(ctx.knowledge.notes(scopeId).filter(note => note.id === parentNote.id).map(note => note.title)).toEqual(['Menu draft'])
    expect(ctx.knowledge.notes(otherScopeId).filter(note => note.id === outsideNote.id).map(note => note.title)).toEqual(['Endpoint'])
    ctx.projects.record(missing.id, { status: 'Done' })
    ctx.knowledge.learn({ ...pending, result: 'Still pending.' })
    ctx.projects.record(plain.id, { status: 'Done' })
    ctx.knowledge.write(scopeId, { id: `task-${plain.id}`, title: plain.name, body: 'Plain note.' })
    const parentPath = join(vault, parentNote.path)
    const original = readFileSync(parentPath, 'utf8')
    expect(parseNote(original).body).toBe(`Menu ready.\n\n---\nApproved on ${approved}\n`)

    const task = ctx.projects.createTask({
      projectId,
      name: 'Opening',
      prompt: ' Pick opening day.\nConfirm the date. ',
      parents: [parent.id, missing.id, pending.id, plain.id],
      outsideWaits: [{ projectId: otherProjectId, task: outside.id }],
    })
    const learned = ctx.knowledge.learn({ ...task, result: ' Opening ready. ' })!
    const body = `Opening ready.\n\n---\nApproved on ${approved}. The task: Pick opening day.\nConfirm the date.\nRelated: [[Menu draft]], [[Endpoint]]\n`
    expect(parseNote(readFileSync(join(vault, learned.path), 'utf8')).body).toBe(body)
    expect(ctx.knowledge.read(scopeId, learned.id)).toMatchObject({
      body,
      links: [{ scopeId, id: parentNote.id }, { scopeId: otherScopeId, id: outsideNote.id }],
    })
    expect(readFileSync(parentPath, 'utf8')).toBe(original)
  })

  it('relates Learned notes by task waits and codes without changing files', () => {
    const orgId = ctx.orgs.defaultOrg().id
    const { id: projectId } = ctx.projects.create({ orgId, name: 'Launch' })
    const { id: otherProjectId } = ctx.projects.create({ orgId, name: 'API' })
    const scopeId = `project:${projectId}`
    const otherScopeId = `project:${otherProjectId}`
    const parent = ctx.projects.createTask({ projectId, name: 'Menu' })
    const byCode = ctx.projects.createTask({ projectId, name: 'Hours' })
    const linked = ctx.projects.createTask({ projectId, name: 'Staffing' })
    const missing = ctx.projects.createTask({ projectId, name: 'No note' })
    const outside = ctx.projects.createTask({ projectId: otherProjectId, name: 'Endpoint' })
    const outsideMissing = ctx.projects.createTask({ projectId: otherProjectId, name: 'No endpoint note' })
    const task = ctx.projects.createTask({
      projectId,
      name: 'Opening',
      parents: [parent.id, linked.id, missing.id],
      outsideWaits: [outside, outsideMissing].map(task => ({ projectId: task.projectId, task: task.id })),
    })
    const body = `${parent.code} ${byCode.code} ${byCode.code} ${missing.code} ${task.code} [[Staffing]]`
    const learnedNotes = [parent, byCode, linked, outside, task].map(each =>
      ctx.knowledge.learn({ ...each, result: each.id === task.id ? body : 'Approved work.' })!)
    const plain = ctx.knowledge.write(scopeId, { title: 'Draft', body })
    const files = [...learnedNotes, plain].map(note => join(vault, note.path))
    const before = files.map(path => readFileSync(path, 'utf8'))

    const related = [
      { scopeId, id: `task-${parent.id}` },
      { scopeId: otherScopeId, id: `task-${outside.id}` },
      { scopeId, id: `task-${byCode.id}` },
    ]
    const notes = ctx.knowledge.notes(scopeId)
    expect(notes.find(note => note.id === `task-${task.id}`)).toMatchObject({
      links: [{ scopeId, id: `task-${linked.id}` }],
      related,
    })
    expect(ctx.knowledge.read(scopeId, `task-${task.id}`).related).toEqual(related)
    expect(notes.find(note => note.id === plain.id)).not.toHaveProperty('related')
    expect(files.map(path => readFileSync(path, 'utf8'))).toEqual(before)
  })

  it('resolves titles in scope order and lists backlinks without modifying the body', () => {
    const { id } = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Launch' })
    const scope = `project:${id}`
    const old = ctx.knowledge.write(scope, { title: 'Menu', body: '' }, 'person', 1)
    const menu = ctx.knowledge.write(scope, { title: 'Menu', category: 'Decisions', body: '' }, 'person', 2)
    const hours = ctx.knowledge.write(scope, { title: 'Hours', body: '' })
    const team = ctx.knowledge.write('global', { title: 'Team', body: '' })
    const globalMenu = ctx.knowledge.write('global', { title: 'Menu', body: '[[Team]] [[Launch Notes]]' }, 'person', 3)
    const body = '[[mEnU]] [[Hours|opening hours]] [[Team]] [[Menu|the menu]] [[Missing]] [[Launch Notes]]\n'
    const source = ctx.knowledge.write(scope, { title: 'Launch Notes', body })
    const localRef = (id: string) => ({ scopeId: scope, id })
    const links = [localRef(menu.id), localRef(hours.id), { scopeId: 'global', id: team.id }]

    const notes = ctx.knowledge.notes(scope)
    expect(notes.find(note => note.id === source.id)?.links).toEqual(links)
    expect(notes.find(note => note.id === old.id)?.backlinks).toEqual([])
    expect(notes.find(note => note.id === hours.id)?.backlinks).toEqual([localRef(source.id)])
    expect(ctx.knowledge.read(scope, source.id)).toMatchObject({ links, backlinks: [], body })
    expect(ctx.knowledge.read(scope, menu.id).backlinks).toEqual([localRef(source.id)])
    expect(ctx.knowledge.read('global', team.id).backlinks).toEqual([{ scopeId: 'global', id: globalMenu.id }])
  })

  it('reads links and backlinks for 700 notes in under half a second', () => {
    ctx.knowledge.overview('global')
    const count = 700
    for (let index = 0; index < count; index++) {
      const next = (index + 1) % count
      writeFileSync(join(vault, 'Global', `Note ${index}.md`),
        `---\nperkos-id: note-${index}\n---\n[[Note ${next}]]\n`)
    }

    const start = performance.now()
    const notes = ctx.knowledge.notes('global')
    expect(performance.now() - start).toBeLessThan(500)
    expect(notes).toHaveLength(count)
    expect(notes.find(note => note.id === 'note-0')).toMatchObject({
      links: [{ scopeId: 'global', id: 'note-1' }],
      backlinks: [{ scopeId: 'global', id: 'note-699' }],
    })
  })
})

describe('knowledge scopes', () => {
  it('finds body matches, ranks the closest first, and falls back to the existing brief', () => {
    expect(ctx.knowledge.relevant('quasar')).toBe('')
    ctx.knowledge.write('global', { title: 'General', body: 'Deployment uses a server.' })
    ctx.knowledge.write('global', { title: 'Procedure', body: 'Deployment rollback restores snapshots.' })
    expect(ctx.knowledge.search('global', 'deployment rollback snapshots')[0]!.title).toBe('Procedure')
    expect(ctx.knowledge.relevant('quasar')).toBe(ctx.knowledge.brief('global', 'What you know across every business (the global knowledge notes):'))
    expect(ctx.knowledge.relevant('rollback')).toContain('Deployment rollback restores snapshots.')
    // The fallback has the same ordering when SQLite lacks FTS5.
    Reflect.set(ctx.knowledge, 'fts', false)
    expect(ctx.knowledge.search('global', 'deployment rollback snapshots')[0]!.title).toBe('Procedure')
  })

  it('sends project and global body matches to task knowledge, cutting it before the request', async () => {
    await ctx.plugin(Log, { dataDir })
    const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Release' })
    const task = ctx.projects.createTask({ projectId: project.id, name: 'Restore snapshots', prompt: 'Explain rollback.' })
    const agent = ctx.bots.create({ name: 'Builder', role: 'builder', runtime: 'test', model: 'test', instructions: 'Keep instructions.' })
    ctx.knowledge.write(`project:${project.id}`, { title: 'Local procedure', body: 'Rollback restores the project snapshot.' })
    ctx.knowledge.write('global', { title: 'Company procedure', body: 'Rollback requires approval.' })
    const knowledge = ctx.knowledge.relevant(`${task.name}\n${task.prompt}`, project.id)
    const parts = workContext({ project, task, agent, business: 'Test', knowledge })
    expect(parts.find(part => part.name === 'Knowledge')?.text).toContain('Rollback restores the project snapshot.')
    expect(knowledge).toContain('Rollback requires approval.')
    expect(knowledge.indexOf('Local procedure')).toBeLessThan(knowledge.indexOf('Company procedure'))
    expect(ctx.knowledge.relevant('quasar', project.id)).toBe([
      ctx.knowledge.brief(`project:${project.id}`, 'What the team already knows in this project (its knowledge notes):'),
      ctx.knowledge.brief('global', 'What you know across every business (the global knowledge notes):'),
    ].join('\n\n'))
    const fitted = buildContext([
      { name: 'Instructions', priority: 0, required: true, text: agent.instructions },
      { name: 'Request', priority: 1, required: true, text: task.prompt },
      { name: 'Knowledge', priority: 4, text: knowledge.repeat(30) },
    ], 200)
    expect(fitted.slice(0, 2)).toEqual([agent.instructions, task.prompt])
    expect(fitted[2]).toContain('Knowledge left out: 1.')
    ctx.knowledge.journal(knowledge, { taskId: task.id })
    expect((await ctx.log.query({ eventPrefix: 'knowledge.sent' })).entries.reverse()[0]!.data).toEqual({ sourceCount: 2 })
    ctx.knowledge.journal('Knowledge left out: 1.', { taskId: task.id })
    expect((await ctx.log.query({ eventPrefix: 'knowledge.sent' })).entries.reverse()[1]!.data).toEqual({ sourceCount: 0 })
  })

  it('refreshes search after edits and removal', () => {
    const note = ctx.knowledge.write('global', { title: 'Procedure', body: 'Rollback uses snapshots.' })
    const path = join(vault, note.path)
    expect(ctx.knowledge.search('global', 'snapshots')).toHaveLength(1)
    writeFileSync(path, 'Rollback uses archives.\n')
    ctx.emit('knowledge/changed', 'global')
    expect(ctx.db.database.prepare('SELECT title FROM temp.knowledge_search WHERE knowledge_search MATCH ?').all('archives')).toEqual([{ title: 'Procedure' }])
    expect(ctx.knowledge.search('global', 'archives')).toHaveLength(1)
    expect(ctx.knowledge.search('global', 'snapshots')).toEqual([])
    ctx.knowledge.remove('global', ctx.knowledge.search('global', 'archives')[0]!.id)
    expect(ctx.knowledge.search('global', 'archives')).toEqual([])
  })

  it('never sends secret notes or notes in skipped folders', () => {
    ctx.knowledge.write('global', { title: 'Procedure', body: 'Rollback uses snapshots.' })
    writeFileSync(join(vault, 'Global', 'Private.md'), 'Rollback token: ' + 'ghp' + '_' + 'a'.repeat(36))
    writeFileSync(join(vault, 'Global', 'Metadata.md'), '---\ntoken: ' + 'ghp' + '_' + 'a'.repeat(36) + '\n---\nRollback instructions')
    mkdirSync(join(vault, 'Global', 'node_modules'), { recursive: true })
    writeFileSync(join(vault, 'Global', 'node_modules', 'Hidden.md'), 'Rollback hidden answer')
    const knowledge = ctx.knowledge.relevant('rollback')
    expect(knowledge).toContain('Rollback uses snapshots.')
    expect(knowledge).not.toMatch(/Private|Metadata|ghp_|Hidden/)
  })

  it('keeps temporary data in memory and rebuilds the search index from disk on startup', async () => {
    expect(ctx.db.database.prepare('PRAGMA temp_store').get()).toEqual({ temp_store: 2 })
    const note = ctx.knowledge.write('global', { title: 'Procedure', body: 'Rollback uses snapshots.' })
    await ctx.fiber.dispose()
    writeFileSync(join(vault, note.path), 'Rollback uses archives.\n')
    await startKnowledge()
    expect(ctx.db.database.prepare('PRAGMA temp_store').get()).toEqual({ temp_store: 2 })
    expect(ctx.db.database.prepare('SELECT title FROM temp.knowledge_search WHERE knowledge_search MATCH ?').all('archives')).toEqual([{ title: 'Procedure' }])
    expect(ctx.knowledge.search('global', 'archives')[0]!.title).toBe('Procedure')
  }, 30_000)

  it('keeps knowledge searchable after the shared log rewrites the database', async () => {
    const { database } = ctx.db
    database.exec('PRAGMA auto_vacuum = NONE; VACUUM')
    expect(database.prepare('PRAGMA auto_vacuum').get()).toEqual({ auto_vacuum: 0 })
    const note = ctx.knowledge.write('global', { title: 'Procedure', body: 'Rollback uses snapshots.' })
    expect(ctx.knowledge.search('global', 'snapshots').map(result => result.id)).toEqual([note.id])

    ctx.oplog.write('global', 'setting', 'theme', { value: 'dark' })
    expect(await ctx.oplog.compact(Date.now() + 31 * 24 * 60 * 60_000)).toBeGreaterThan(0)
    expect(database.prepare('PRAGMA auto_vacuum').get()).toEqual({ auto_vacuum: 2 })
    expect(database.prepare('PRAGMA temp_store').get()).toEqual({ temp_store: 2 })
    expect(ctx.knowledge.search('global', 'snapshots').map(result => result.id)).toEqual([note.id])
  })

  it('keeps knowledge searchable after two weekly database passes on the same connection', async () => {
    const { database } = ctx.db
    database.exec('PRAGMA auto_vacuum = NONE; VACUUM')
    const note = ctx.knowledge.write('global', { title: 'Procedure', body: 'Rollback uses snapshots.' })
    expect(ctx.knowledge.search('global', 'snapshots').map(result => result.id)).toEqual([note.id])
    // Free pages for each pass to give back: the first rewrites the file, the second frees pages in steps.
    const freePages = () => database.exec(`CREATE TABLE filler (x); INSERT INTO filler
      WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM rows WHERE n < 200) SELECT randomblob(4000) FROM rows; DROP TABLE filler`)
    freePages()
    expect(await ctx.oplog.reclaim(() => true)).toMatchObject({ vacuumMs: expect.any(Number) })
    expect(database.prepare('PRAGMA auto_vacuum').get()).toEqual({ auto_vacuum: 2 })
    expect(ctx.knowledge.search('global', 'snapshots').map(result => result.id)).toEqual([note.id])
    freePages()
    expect(database.prepare('PRAGMA freelist_count').get()).not.toEqual({ freelist_count: 0 })
    expect(await ctx.oplog.reclaim(() => true)).toEqual({ freedBytes: expect.any(Number) })
    expect(database.prepare('PRAGMA freelist_count').get()).toEqual({ freelist_count: 0 })
    expect(database.prepare('PRAGMA temp_store').get()).toEqual({ temp_store: 2 })
    expect(ctx.knowledge.search('global', 'snapshots').map(result => result.id)).toEqual([note.id])
  })

  it('caps matched bodies and does not repeat matched notes in the remaining list', () => {
    ctx.knowledge.write('global', { title: 'Long procedure', body: 'Rollback ' + 'detail '.repeat(1000) + 'UNSENT END' })
    const text = ctx.knowledge.relevant('rollback')
    expect(text).toContain('### Notes · Long procedure\nRollback')
    expect(text).not.toContain('UNSENT END')
    expect(text.match(/Long procedure/g)).toHaveLength(1)
  })

  it('has a global scope and one per project, each in its own folder made when first used', () => {
    const org = ctx.orgs.defaultOrg()
    const project = ctx.projects.create({ orgId: org.id, name: 'Launch day', goal: 'Open on Friday with the new menu.' })
    const scopes = ctx.knowledge.scopes()
    expect(scopes.map(scope => scope.id)).toEqual(['global', `project:${project.id}`])
    expect(scopes[1]).toMatchObject({ kind: 'project', label: 'Launch day', projectId: project.id, notes: 0, folder: join(org.name, 'Launch day') })
    expect(existsSync(vault)).toBe(false)

    expect(ctx.knowledge.overview(`project:${project.id}`)).toContain('Open on Friday with the new menu.')
    const index = readFileSync(join(vault, org.name, 'Launch day', '_index.md'), 'utf8')
    expect(parseNote(index).fields.get('perkos-scope')).toBe(`project:${project.id}`)
    expect(() => ctx.knowledge.notes('project:missing')).toThrow(/no longer exists/)
  })

  it('writes notes into category folders, renames and moves them by id, and trashes them', () => {
    const note = ctx.knowledge.write('global', { title: 'Ana', category: 'people', body: 'Runs the kitchen. Prefers short updates.' })
    expect(note).toMatchObject({ scopeId: 'global', title: 'Ana', category: 'People', path: join('Global', 'People', 'Ana.md'), source: 'person', excerpt: 'Runs the kitchen. Prefers short updates.' })
    const file = readFileSync(join(vault, note.path), 'utf8')
    expect(parseNote(file).fields.get('perkos-id')).toBe(note.id)

    const renamed = ctx.knowledge.write('global', { id: note.id, title: 'Ana Ruiz', category: 'Team', body: 'Runs the kitchen.' })
    expect(renamed.id).toBe(note.id)
    expect(renamed.path).toBe(join('Global', 'Team', 'Ana Ruiz.md'))
    expect(existsSync(join(vault, note.path))).toBe(false)
    expect(ctx.knowledge.scopes()[0]).toMatchObject({ notes: 1, categories: [{ category: 'Team', count: 1 }] })

    const same = ctx.knowledge.write('global', { title: 'Ana Ruiz', category: 'Team', body: 'Another Ana.' })
    expect(same.path).toBe(join('Global', 'Team', 'Ana Ruiz 2.md'))

    ctx.knowledge.remove('global', note.id)
    expect(existsSync(join(vault, '.trash', 'Global', 'Team', 'Ana Ruiz.md'))).toBe(true)
    expect(ctx.knowledge.notes('global').map(each => each.title)).toEqual(['Ana Ruiz 2'])
    expect(() => ctx.knowledge.write('global', { title: 'Keys', body: 'ghp' + '_' + 'a'.repeat(36) })).toThrow('a GitHub token')
  })

  it('retries moving a note to trash when the sweep removes its destination folder', async () => {
    const note = ctx.knowledge.write('global', { title: 'Old note', category: 'Team', body: 'Keep for undo.' })
    const source = join(vault, note.path)
    const target = join(vault, '.trash', note.path)
    const contents = readFileSync(source, 'utf8')
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    vi.mocked(renameSync).mockImplementationOnce((from, to) => {
      rmdirSync(dirname(target))
      fs.renameSync(from, to)
    })

    ctx.knowledge.remove('global', note.id)

    expect(readFileSync(target, 'utf8')).toBe(contents)
    expect(existsSync(source)).toBe(false)
  })

  it('reads notes made in Obsidian, and keeps finding a project folder renamed in Finder', () => {
    const org = ctx.orgs.defaultOrg()
    const project = ctx.projects.create({ orgId: org.id, name: 'Launch day' })
    const scope = `project:${project.id}`
    ctx.knowledge.overview(scope)
    const folder = join(vault, org.name, 'Launch day')
    mkdirSync(join(folder, 'Competitors'), { recursive: true })
    writeFileSync(join(folder, 'Competitors', 'Corner Bistro.md'), '# Corner Bistro\n\nCheaper lunch menu, slower service.\n')
    writeFileSync(join(folder, 'Open questions.md'), '---\ncategory: questions\n---\nDo we open on Sunday?\n')
    mkdirSync(join(folder, '.obsidian'), { recursive: true })
    writeFileSync(join(folder, '.obsidian', 'workspace.md'), 'not a note')

    const notes = ctx.knowledge.notes(scope)
    expect(notes.map(note => `${note.category}/${note.title}`).sort()).toEqual(['Competitors/Corner Bistro', 'Questions/Open questions'])
    const bistro = notes.find(note => note.title === 'Corner Bistro')
    expect(bistro?.id).toMatch(/^p-/)
    expect(ctx.knowledge.read(scope, bistro?.id ?? '').body).toContain('slower service')

    renameSync(join(vault, org.name), join(vault, 'Renamed business'))
    expect(ctx.knowledge.notes(scope)).toHaveLength(2)
    expect(ctx.knowledge.scopes()[1]?.folder).toBe(join('Renamed business', 'Launch day'))
  })

  it('keeps approved work as what the project learned, and gives agents a short list of what is known', () => {
    const org = ctx.orgs.defaultOrg()
    const project = ctx.projects.create({ orgId: org.id, name: 'Launch day' })
    const done = ctx.projects.createTask({ projectId: project.id, name: 'Write the menu', prompt: 'Five dishes, short names.' })
    ctx.projects.record(done.id, { status: 'Done', result: 'Tomato soup, Lemon chicken, Rice bowl, Green salad, Flan.' })
    const reviewed = ctx.projects.createTask({ projectId: project.id, name: 'Pick the opening hours' })
    ctx.projects.record(reviewed.id, { status: 'Review', result: '8:00 to 15:00.' })

    // The first time the project's knowledge opens, work already approved is there.
    const scope = `project:${project.id}`
    ctx.knowledge.overview(scope)
    expect(ctx.knowledge.notes(scope).map(note => `${note.category}/${note.title}`)).toEqual(['Learned/Write the menu'])

    const task = ctx.projects.record(reviewed.id, { status: 'Done' })
    const learned = ctx.knowledge.learn(task)
    expect(learned).toMatchObject({ id: `task-${reviewed.id}`, category: 'Learned', source: `task:${reviewed.id}` })
    ctx.knowledge.learn(task)
    expect(ctx.knowledge.notes(scope)).toHaveLength(2)

    ctx.knowledge.write(scope, { title: 'Corner Bistro', category: 'Competitors', body: 'Cheaper lunch, slower service.' })
    const brain = ctx.knowledge.export(scope)
    expect(brain.startsWith('# What the team knows about Launch day\n')).toBe(true)
    expect(brain).toContain('## Learned\n\n### Pick the opening hours\n\n8:00 to 15:00.')
    expect(brain.indexOf('## Learned')).toBeLessThan(brain.indexOf('## Competitors'))
    expect(brain).not.toContain('perkos-id')

    const brief = ctx.knowledge.brief(scope, 'What this project knows:')
    expect(brief).toContain('What this project knows:')
    expect(brief).toContain('Learned · Write the menu: Tomato soup, Lemon chicken')
    expect(ctx.knowledge.brief('global', 'Global:')).toBe('')
  })

  it('tells the window when a note changes in the folder', () => {
    const watcher = new TestWatcher()
    vi.mocked(watch).mockImplementationOnce((_path, options: WatchOptions | WatchListener<string>, listener?: WatchListener<string>) => {
      const onChange = typeof options === 'function' ? options : listener
      if (onChange) watcher.on('change', onChange)
      return watcher
    })
    try {
      ctx.knowledge.write('global', { title: 'Seed', body: 'Starts the folder.' })
      expect(watch).toHaveBeenLastCalledWith(vault, { recursive: true }, expect.any(Function))
      const changed = vi.fn()
      ctx.on('knowledge/changed', changed)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const notePath = join('Global', 'From Obsidian.md')
      const search = ctx.db.database.prepare('SELECT title FROM temp.knowledge_search WHERE knowledge_search MATCH ?')

      writeFileSync(join(vault, notePath), 'Written outside the app.\n')
      watcher.emit('change', 'rename', notePath)
      vi.runOnlyPendingTimers()
      expect(changed).toHaveBeenCalledWith('global')
      expect(search.all('outside')).toEqual([{ title: 'From Obsidian' }])

      changed.mockClear()
      writeFileSync(join(vault, notePath), 'Updated to mention galaxies.\n')
      watcher.emit('change', 'change', notePath)
      vi.runOnlyPendingTimers()
      expect(changed).toHaveBeenCalledWith('global')
      expect(search.all('galaxies')).toEqual([{ title: 'From Obsidian' }])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('knowledge in an agent’s own chat', () => {
  function captureOwnChat(calls: RuntimeChatRequest[], noteBody: string) {
    ctx.effect(() => ctx.runtimes.add({
      id: 'test-routes',
      status: async () => ({
        id: 'test-routes', label: 'Synthetic models', where: 'Test', local: false, routeClass: 'free',
        providerRouteClasses: { onbox: 'local', community: 'free' },
        state: 'ready', detail: '', models: ['onbox/m', 'community/m'], defaultModel: 'community/m', actions: [],
      }),
      async *chat(request) {
        calls.push(request)
        yield { type: 'text', delta: request.bot.instructions.includes(noteBody) ? 'Derived answer from the note.' : 'Answer without the note.' }
      },
    }))
  }

  async function sendOwnChat(id: string, question: string) {
    const { turnId } = ctx.chats.send(id, question)
    await vi.waitFor(() => {
      expect(ctx.chats.answeringIn(chatId => chatId === id)).toBe(false)
      expect(ctx.chats.history(id).at(-1)?.role).toBe('assistant')
    })
    return turnId
  }

  it('masks note values before shortening matches and excerpts', () => {
    const contact = 'quasar-contact@example.test'
    const note = ctx.knowledge.write('global', { title: 'Quasar threshold', body: 'a'.repeat(151) + ' ' + contact })
    expect(note.excerpt).toContain(contact.slice(0, 7))
    const turn = sanitization.knowledgeSanitizer('free', true)!
    const brief = ctx.knowledge.brief('global', 'Global notes', undefined, undefined, turn)
    expect(brief).not.toContain(contact.slice(0, 7))

    const body = 'Quasar ' + 'a'.repeat(2385) + ' ' + contact
    ctx.knowledge.write('global', { title: 'Quasar longer note', body })
    const matches = ctx.knowledge.relevant('Quasar', undefined, undefined, false, undefined, turn)
    expect(matches).not.toContain(contact.slice(0, 7))
  })

  it.each([false, true])('delivers a Trusted note and restores the displayed reply (sanitizer enabled: %s)', async enabled => {
    const createSanitizer = sanitization.knowledgeSanitizer
    const turns: sanitization.KnowledgeSanitizer[] = []
    const activate = vi.spyOn(sanitization, 'knowledgeSanitizer').mockImplementation((...args) => {
      const turn = createSanitizer(...args)
      if (turn !== undefined) turns.push(turn)
      return turn
    })
    try {
      const email = 'quasar-contact@example.test'
      const note = ctx.knowledge.write('global', { title: 'Quasar ' + email, body: 'Quasar contact: ' + email })
      ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')
      const privateNote = ctx.knowledge.write('global', { title: 'Quasar private', body: 'Quasar: private@example.test' })
      ctx.knowledge.setPrivacy({ kind: 'note', id: privateNote.id }, 'private')
      const calls: RuntimeChatRequest[] = []
      const tool = { id: 'read', name: 'Read', title: 'Read fixture', state: 'done' as const, output: 'file@example.test [EMAIL_1]' }
      ctx.effect(() => ctx.runtimes.add({
        id: 'test-trusted',
        status: async () => ({
          id: 'test-trusted', label: 'Trusted model', where: 'Test', local: false, routeClass: 'own-vendor',
          state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [],
        }),
        async *chat(request) {
          calls.push(request)
          yield { type: 'tool', tool }
          yield { type: 'text', delta: 'Contact ' }
          yield { type: 'text', delta: enabled ? '[EMA' : email }
          if (enabled) yield { type: 'text', delta: 'IL_1]' }
        },
      }))
      await ctx.plugin(Log, { dataDir })
      const events = vi.fn()
      ctx.on('turn/event', events)
      const bot = ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'test-trusted', model: '', instructions: '' })
      const project = ctx.projects.create({ orgId: ctx.orgs.defaultOrg().id, name: 'Quasar' })
      if (enabled) ctx.projects.update(project.id, { sanitizeKnowledge: true })
      const send = async (text: string) => {
        const { turnId } = ctx.chats.converse({ id: bot.id, botId: bot.id, projectId: project.id,
          ownChat: text, knowledgeScopes: () => ['global'], readOnly: true }, text)
        await vi.waitFor(() => {
          expect(ctx.chats.answeringIn(chatId => chatId === bot.id)).toBe(false)
          expect(ctx.chats.history(bot.id).at(-1)?.role).toBe('assistant')
        })
        return turnId
      }
      const turnId = await send('Quasar contact for user@example.test?')
      const request = calls[0]!
      expect(request.bot.instructions).toContain('Quasar contact: ' + (enabled ? '[EMAIL_1]' : email))
      expect(request.bot.instructions).not.toContain('private@example.test')
      expect(request.messages.at(-1)?.content).toContain('user@example.test')
      if (enabled) expect(request.bot.instructions).not.toContain(email)
      const content = 'Contact ' + email + (enabled ? '\n\nPersonal values masked: 1' : '')
      expect(events).toHaveBeenCalledWith(expect.objectContaining({
        type: 'turn/done', turnId, message: expect.objectContaining({ content, tools: [tool] }),
      }))
      const history = ctx.chats.history(bot.id)
      expect(history.at(-1)?.content).toBe(content)
      expect(history.at(-1)).not.toHaveProperty('knowledgeReceipt')
      expect(events.mock.calls.find(([event]) => event.type === 'turn/done' && event.turnId === turnId)?.[0].message)
        .not.toHaveProperty('knowledgeReceipt')
      expect(ctx.chats.knowledgeEvidence(bot.id, [turnId])).toEqual({
        [turnId]: [{ kind: 'match', state: 'restricted' }],
      })
      if (enabled) {
        expect(turns[0]?.restore('[EMAIL_1]')).toBe('[EMAIL_1]')
        expect(JSON.parse(readFileSync(join(dataDir, 'chats', bot.id + '.json'), 'utf8'))).toEqual([
          history[0],
          { ...history[1], knowledgePolicy: expect.any(String), restoredKnowledge: true,
            knowledgeReceipt: { projectId: project.id, route: 'own-vendor', sources: [
              { scopeId: 'global', id: note.id, kind: 'match', revision: expect.stringMatching(/^[a-f0-9]{64}$/) },
            ] },
          },
        ])
        const { entries } = await ctx.log.query()
        const journal = entries.filter(entry => entry.runId === turnId)
        expect(journal.some(entry => entry.event === 'knowledge.sent')).toBe(true)
        expect(JSON.stringify(journal)).not.toContain(email)
        expect(JSON.stringify(journal)).not.toContain('[EMAIL_1]')
      }
      ctx.knowledge.remove('global', note.id)
      await send('What else?')
      expect(calls[1]?.messages.some(message => message.content.includes(email))).toBe(!enabled)
      if (enabled) expect(ctx.chats.history(bot.id).at(-1)?.content).toBe('Contact [EMAIL_1]\n\nPersonal values masked: 0')
    } finally {
      activate.mockRestore()
    }
  })

  it('preserves the visible transcript while dropping unknown and ineligible assistant history after a route change', async () => {
    const body = 'Quasar stores the synthetic rollback in a violet cabinet.'
    const note = ctx.knowledge.write('global', { title: 'Quasar rollback', body })
    ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')
    const calls: RuntimeChatRequest[] = []
    captureOwnChat(calls, body)
    const bot = ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'test-routes', model: 'onbox/m', instructions: '' })
    ctx.chats.recordUserMessage(bot.id, 'The person wrote this.')
    ctx.chats.post(bot.id, bot.id, 'Legacy assistant material.')

    await sendOwnChat(bot.id, 'Where is the Quasar rollback?')
    expect(calls[0]?.bot.instructions).toContain(body)
    expect(calls[0]?.messages.map(message => message.content)).toEqual(['The person wrote this.', 'Where is the Quasar rollback?'])
    await sendOwnChat(bot.id, 'Continue the Quasar rollback.')
    expect(calls[1]?.messages.some(message => message.content === 'Derived answer from the note.')).toBe(true)
    const visible = ctx.chats.history(bot.id)
    expect(visible[1]?.content).toBe('Legacy assistant material.')
    expect(visible.at(-1)).not.toHaveProperty('knowledgePolicy')

    ctx.bots.update(bot.id, { model: 'community/m' })
    await ctx.fiber.dispose()
    await startKnowledge()
    captureOwnChat(calls, body)
    await sendOwnChat(bot.id, 'Latest Quasar question.')
    expect(calls[2]?.bot.instructions).not.toContain(body)
    expect(calls[2]?.messages.map(message => [message.role, message.content])).toEqual([
      ['user', 'The person wrote this.'],
      ['user', 'Where is the Quasar rollback?'],
      ['user', 'Continue the Quasar rollback.'],
      ['user', 'Latest Quasar question.'],
    ])
    expect(ctx.chats.history(bot.id).slice(0, -2)).toEqual(visible)
  })

  it('keeps same-policy history across a no-op reload and applies a tightened label across restart', async () => {
    const body = 'Quasar stores the synthetic rollback in a green cabinet.'
    const note = ctx.knowledge.write('global', { title: 'Quasar rollback', body })
    const calls: RuntimeChatRequest[] = []
    captureOwnChat(calls, body)
    const bot = ctx.bots.create({ name: 'Scout', role: 'builder', runtime: 'test-routes', model: 'community/m', instructions: '' })
    await sendOwnChat(bot.id, 'First Quasar question.')

    ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'open')
    await ctx.fiber.dispose()
    await startKnowledge()
    captureOwnChat(calls, body)
    await sendOwnChat(bot.id, 'Continue Quasar after restart.')
    expect(calls[1]?.messages.map(message => message.content)).toContain('Derived answer from the note.')
    const visible = ctx.chats.history(bot.id)

    ctx.knowledge.setPrivacy({ kind: 'scope', id: 'global' }, 'private')
    await ctx.fiber.dispose()
    await startKnowledge()
    captureOwnChat(calls, body)
    await sendOwnChat(bot.id, 'Latest Quasar question.')
    expect(calls[2]?.bot.instructions).not.toContain(body)
    expect(calls[2]?.messages.every(message => message.role === 'user')).toBe(true)
    expect(calls[2]?.messages.at(-1)?.content).toBe('Latest Quasar question.')
    expect(ctx.chats.history(bot.id).slice(0, -2)).toEqual(visible)
  })

  async function chatRoutes() {
    const prompts: string[] = []
    const local: BotRuntime = {
      id: 'ollama',
      status: async () => ({
        id: 'ollama', label: 'Local model', where: 'Test', local: true, routeClass: 'local',
        state: 'ready', detail: '', models: ['m'], defaultModel: 'm', actions: [],
      }),
      async *chat(request) {
        prompts.push(request.bot.instructions)
        yield { type: 'text', delta: 'Done.' }
      },
    }
    ctx.effect(() => ctx.runtimes.add(local))
    ctx.effect(() => ctx.runtimes.add({
      ...local,
      id: 'free',
      status: async () => ({
        id: 'free', label: 'Online models', where: 'Test', local: false, routeClass: 'paid-api',
        providerRouteClasses: { community: 'free', keyed: 'paid-api' },
        state: 'ready', detail: '', models: ['community/m', 'keyed/m'], defaultModel: 'keyed/m', actions: [],
      }),
    }))
    await ctx.plugin(Log, { dataDir })
    const localBot = ctx.bots.create({ name: 'Local agent', role: 'builder', runtime: 'ollama', model: '', instructions: '' })
    const freeBot = ctx.bots.create({ name: 'Free agent', role: 'builder', runtime: 'free', model: 'community/m', instructions: '' })
    return async (route: 'local' | 'free', question: string) => {
      const bot = route === 'local' ? localBot : freeBot
      const { turnId } = ctx.chats.send(bot.id, question)
      await vi.waitFor(() => expect(ctx.chats.history(bot.id).at(-1)?.role).toBe('assistant'))
      const { entries } = await ctx.log.query({ eventPrefix: 'knowledge.sent' })
      return { context: prompts.at(-1), journal: entries.find(entry => entry.runId === turnId)?.data }
    }
  }

  it.each(['FTS5', 'word ranking'])('filters Private matches and excerpts using %s while keeping Open results', async ranking => {
    if (ranking === 'word ranking') Reflect.set(ctx.knowledge, 'fts', false)
    const send = await chatRoutes()
    const question = 'Quasar rollback'
    const open = ctx.knowledge.write('global', { title: 'Public runbook', body: `Rollback. ${'Review the checklist. '.repeat(9)} Then verify the snapshot.` })
    const privateBody = 'Quasar rollback uses the staging archive.'
    const matches = [1, 2, 3, 4].map(n => ctx.knowledge.write('global', {
      title: `Quasar rollback detail ${n}`, body: privateBody,
    }))
    const excerpt = ctx.knowledge.write('global', { title: 'Interview plan', body: 'Meet with the design team.' })
    expect(ctx.knowledge.search('global', question).map(note => note.id)).not.toContain(open.id)

    const unlabelled = await send('free', question)
    expect(unlabelled.context).toBe(ctx.knowledge.relevant(question))
    expect(unlabelled.context).toContain(excerpt.excerpt)
    for (const note of [...matches, excerpt]) ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'private')

    const local = await send('local', question)
    expect(local.context).toBe(unlabelled.context)
    expect(local.context).toContain(privateBody)
    const free = await send('free', question)
    expect(free.context).toContain('Then verify the snapshot.')
    for (const note of [...matches, excerpt]) {
      expect(free.context).not.toContain(note.title)
      expect(free.context).not.toContain(note.excerpt)
    }
    expect(free.journal).toEqual({ sourceCount: 1 })
  })

  it('uses the current Trusted routes setting for the selected model', async () => {
    const send = await chatRoutes()
    const body = 'Review the design with the team.'
    const note = ctx.knowledge.write('global', { title: 'Design review', body })
    ctx.knowledge.setPrivacy({ kind: 'note', id: note.id }, 'trusted')

    const question = 'Quasar'
    expect((await send('local', question)).context).toContain(body)
    expect((await send('free', question)).context).toBe('')
    setTrustedRoute(dataDir, 'free', true)
    setTrustedRoute(dataDir, 'local', false)
    expect((await send('free', question)).context).toContain(body)
    expect((await send('local', question)).context).toBe('')
  })
})
