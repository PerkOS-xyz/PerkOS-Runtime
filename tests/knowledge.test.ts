import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { EventEmitter } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Bots } from '../src/main/core/bots'
import { Knowledge } from '../src/main/core/knowledge'
import { excerptOf, fileTitle, formatNote, looksSecret, parseNote } from '../src/main/core/knowledge/note'
import { Orgs } from '../src/main/core/orgs'
import { Projects } from '../src/main/core/projects'
import { sharedData } from './shared-data'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, watch: vi.fn(fs.watch) }
})

let dataDir: string
let vault: string
let ctx: Context

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'perkos-knowledge-'))
  vault = join(dataDir, 'PerkOS Knowledge')
  ctx = new Context()
  await ctx.plugin(Orgs, { dataDir })
  await ctx.plugin(Bots, { dataDir })
  await sharedData(ctx, dataDir)
  await ctx.plugin(Projects, { dataDir })
  await ctx.plugin(Knowledge, { dir: vault })
})

afterEach(async () => {
  await ctx.fiber.dispose()
  vi.restoreAllMocks()
  rmSync(dataDir, { recursive: true, force: true })
})

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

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

describe('knowledge scopes', () => {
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
    expect(() => ctx.knowledge.write('global', { title: 'Keys', body: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' })).toThrow(/key, a token or a password/)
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

  it('tells the window when a note changes in the folder', async () => {
    // Drive the OS callback directly: native notifications depend on the host sandbox.
    let changedOnDisk!: (event: string, path: string) => void
    vi.mocked(watch).mockImplementationOnce((...args: unknown[]) => {
      changedOnDisk = args[2] as typeof changedOnDisk
      return Object.assign(new EventEmitter(), { close: vi.fn(), ref: vi.fn(), unref: vi.fn() }) as FSWatcher
    })
    ctx.knowledge.write('global', { title: 'Seed', body: 'Starts the folder.' })
    const changed: string[] = []
    ctx.on('knowledge/changed', scopeId => {
      changed.push(scopeId)
    })
    writeFileSync(join(vault, 'Global', 'From Obsidian.md'), 'Written outside the app.\n')
    changedOnDisk('rename', join('Global', 'From Obsidian.md'))
    await until(() => changed.includes('global'))
    expect(ctx.knowledge.notes('global').map(note => note.title)).toContain('From Obsidian')
  })
})
