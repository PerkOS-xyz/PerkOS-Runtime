/**
 * The `knowledge` service: what the system knows, as Markdown notes in one
 * folder of this node (`<dataDir>/knowledge`). The files are the truth;
 * nothing is kept elsewhere. Any Markdown editor reads them, but the app
 * never opens the folder in another app that syncs it by itself (such as
 * Obsidian with Obsidian Sync): syncing knowledge between nodes is this
 * app's own work.
 *
 *   knowledge/
 *     Global/                 what Sparky and every agent know, across the businesses
 *       _index.md             `perkos-scope: global`
 *       People/Ana.md
 *     My business/
 *       Launch day/           one project's knowledge
 *         _index.md           `perkos-scope: project:<id>`
 *         Learned/Menu.md     work the person approved
 *
 * A scope is found by the `perkos-scope` its `_index.md` names, so a folder
 * renamed in the file manager keeps its knowledge. A note's category is its
 * `category` in the frontmatter, or the subfolder it sits in. Notes written
 * here carry a `perkos-id`, so renaming or moving one keeps it the same note.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, type FSWatcher, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { type Context, Service } from '@deepseek-ai/cordis'
import type { KnowledgeDraft, KnowledgeNote, KnowledgeNoteView, KnowledgeScope, Project, Task } from '../../shared/contract'
import type {} from './chats'
import { excerptOf, fileTitle, formatNote, looksSecret, parseNote } from './knowledge/note'

declare module '@deepseek-ai/cordis' {
  interface Context {
    knowledge: Knowledge
  }
  interface Events {
    /** Notes in a scope changed, through the app or in the folder; `*` when it is not known which. */
    'knowledge/changed'(scopeId: string): void
  }
}

export interface KnowledgeConfig {
  /** The knowledge folder, such as `<dataDir>/knowledge`. */
  dir: string
}

export const GLOBAL_SCOPE = 'global'
const INDEX = '_index.md'
/** Folders that are never knowledge: editors' settings (Obsidian plugins keep tokens there), trash, repositories. */
const SKIPPED = new Set(['.obsidian', '.trash', '.git', 'node_modules'])
/** Notes with no category, at the top of their scope's folder. */
const PLAIN = 'Notes'
/** Work the person approved lands here. */
export const LEARNED = 'Learned'
/** The most notes one scope lists. */
const MOST_NOTES = 2000
/** How much of a scope's notes an agent reads with every turn. */
const BRIEF_CHARS = 1800

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** A category as a folder name and a label: trimmed, first letter up. */
function categoryOf(value: string | undefined): string {
  const clean = fileTitle(value ?? '').slice(0, 40)
  return value === undefined || value.trim() === '' || clean === 'Untitled' ? PLAIN : clean.charAt(0).toUpperCase() + clean.slice(1)
}

/** Write a file through a temporary file and a rename, so an editor never reads half a note. */
function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = join(dirname(path), `.${basename(path)}.perkos-tmp`)
  writeFileSync(temporary, text, { mode: 0o600 })
  renameSync(temporary, path)
}

export class Knowledge extends Service {
  static readonly inject = ['projects', 'orgs']

  readonly dir: string
  private watcher: FSWatcher | undefined
  private readonly changedPaths = new Set<string>()
  private timer: NodeJS.Timeout | undefined

  constructor(ctx: Context, config: KnowledgeConfig) {
    super(ctx, 'knowledge')
    this.dir = config.dir
    if (existsSync(this.dir)) this.watchFolder()
    // Every agent's own chat reads the global knowledge.
    ctx.effect(() => ctx.get('chats')?.brief(() => this.brief(GLOBAL_SCOPE, 'What you know across every business (the global knowledge notes):')) ?? (() => undefined))
    ctx.effect(() => () => {
      this.watcher?.close()
      this.watcher = undefined
      if (this.timer !== undefined) clearTimeout(this.timer)
    })
  }

  /** Changes made in the folder by another editor reach the window too, a moment after they settle. */
  private watchFolder(): void {
    if (this.watcher !== undefined) return
    try {
      this.watcher = watch(this.dir, { recursive: true }, (_event, filename) => {
        if (filename === null) return
        const path = String(filename)
        if (path.split(sep).some(part => SKIPPED.has(part)) || path.endsWith('.perkos-tmp')) return
        this.changedPaths.add(path)
        if (this.timer !== undefined) return
        this.timer = setTimeout(() => {
          this.timer = undefined
          this.announce(this.drain())
        }, 300)
        this.timer.unref()
      })
      this.watcher.on('error', () => {
        this.watcher?.close()
        this.watcher = undefined
      })
    } catch {
      // A folder that cannot be watched still works; the window reloads when it opens.
    }
  }

  private drain(): string[] {
    const paths = [...this.changedPaths]
    this.changedPaths.clear()
    return paths
  }

  private announce(paths: string[]): void {
    const folders = [...this.located()].sort((a, b) => b[1].length - a[1].length)
    const scopes = new Set<string>()
    for (const path of paths) {
      const owner = folders.find(([, folder]) => path === folder || path.startsWith(`${folder}${sep}`))
      scopes.add(owner?.[0] ?? '*')
    }
    for (const scopeId of scopes) this.ctx.emit('knowledge/changed', scopeId)
  }

  /** @returns the knowledge folder on this computer. */
  folder(): string {
    return this.dir
  }

  /** Each scope's folder, by the `perkos-scope` its `_index.md` names, up to two levels down. */
  private located(): Map<string, string> {
    const found = new Map<string, string>()
    if (!existsSync(this.dir)) return found
    const visit = (folder: string, depth: number): void => {
      if (folder !== '') {
        const scope = this.scopeIn(folder)
        if (scope !== undefined && !found.has(scope)) found.set(scope, folder)
      }
      if (depth >= 2) return
      let entries
      try {
        entries = readdirSync(join(this.dir, folder), { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (entry.isDirectory() && !entry.name.startsWith('.') && !SKIPPED.has(entry.name)) visit(folder === '' ? entry.name : join(folder, entry.name), depth + 1)
      }
    }
    visit('', 0)
    return found
  }

  /** @returns the scope a folder's `_index.md` names, if it has one. */
  private scopeIn(folder: string): string | undefined {
    const index = join(this.dir, folder, INDEX)
    if (!existsSync(index)) return undefined
    try {
      return parseNote(readFileSync(index, 'utf8')).fields.get('perkos-scope')
    } catch {
      return undefined
    }
  }

  private projectOf(scopeId: string): Project | undefined {
    return scopeId.startsWith('project:') ? this.ctx.projects.project(scopeId.slice('project:'.length)) : undefined
  }

  /** Where a scope's folder goes when it does not exist yet, and the overview it starts with. */
  private plan(scopeId: string): { folder: string; label: string; index: string; project?: Project } {
    if (scopeId === GLOBAL_SCOPE) {
      return {
        folder: 'Global',
        label: 'Global',
        index: [
          '# Global knowledge',
          '',
          'What Sparky and your agents know across every business: you, your businesses, the people and tools you work with, and what the team learned.',
          '',
          'Each note is a Markdown file: edit them in PerkOS Agent, or in any text editor.',
          '',
        ].join('\n'),
      }
    }
    const project = this.projectOf(scopeId)
    if (project === undefined) throw new Error('That project no longer exists.')
    const business = this.ctx.orgs.list().find(org => org.id === project.orgId)?.name ?? 'Business'
    return {
      folder: join(fileTitle(business), fileTitle(project.name)),
      label: project.name,
      project,
      index: [
        `# ${project.name}`,
        '',
        project.goal.trim() === '' ? 'What this project is for, in a sentence or two.' : project.goal.trim(),
        '',
        `What the team knows and decided in this project. Work you approve lands in ${LEARNED}.`,
        '',
      ].join('\n'),
    }
  }

  /** @returns the scope's folder, relative to the knowledge folder, if it exists. */
  private locate(scopeId: string): string | undefined {
    return this.located().get(scopeId)
  }

  /** @returns the scope's folder, relative to the knowledge folder, made with its overview when it did not exist. */
  private ensure(scopeId: string): string {
    const known = this.locate(scopeId)
    if (known !== undefined) return known
    const { folder, index, project } = this.plan(scopeId)
    let target = folder
    for (let n = 2; existsSync(join(this.dir, target, INDEX)); n++) target = `${folder} ${n}`
    writeText(join(this.dir, target, INDEX), formatNote({ fields: new Map([['perkos-scope', scopeId]]), body: index }))
    this.watchFolder()
    // A project's knowledge starts with the work already approved on its board.
    if (project !== undefined) {
      for (const task of this.ctx.projects.board(project.id)) if (task.status === 'Done' && task.result !== undefined) this.tryLearn(task)
    }
    return target
  }

  /** @returns every scope: the global one, then one per project, with what each holds. */
  scopes(): KnowledgeScope[] {
    const located = this.located()
    const describe = (id: string, kind: KnowledgeScope['kind'], label: string, project?: Project): KnowledgeScope => {
      const folder = located.get(id)
      const notes = folder === undefined ? [] : this.files(folder)
      const counts = new Map<string, number>()
      for (const note of notes) counts.set(note.category, (counts.get(note.category) ?? 0) + 1)
      return {
        id,
        kind,
        label,
        ...(project === undefined ? {} : { projectId: project.id, orgId: project.orgId }),
        folder: folder ?? this.plan(id).folder,
        notes: notes.length,
        categories: [...counts].map(([category, count]) => ({ category, count })).sort((a, b) => b.count - a.count || a.category.localeCompare(b.category)),
      }
    }
    return [
      describe(GLOBAL_SCOPE, 'global', 'Global'),
      ...this.ctx.projects.list().map(project => describe(`project:${project.id}`, 'project', project.name, project)),
    ]
  }

  /** The Markdown files of a scope's folder, without its overview or the folders of other scopes inside it. */
  private files(folder: string): Array<{ path: string; category: string }> {
    const found: Array<{ path: string; category: string }> = []
    const visit = (current: string): void => {
      let entries
      try {
        entries = readdirSync(join(this.dir, current), { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (found.length >= MOST_NOTES) return
        if (entry.name.startsWith('.') || SKIPPED.has(entry.name)) continue
        const path = join(current, entry.name)
        if (entry.isDirectory()) {
          if (this.scopeIn(path) === undefined) visit(path)
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md') && !(current === folder && entry.name === INDEX)) {
          const nested = relative(folder, current)
          found.push({ path, category: nested === '' ? PLAIN : categoryOf(nested.split(sep)[0]) })
        }
      }
    }
    visit(folder)
    return found
  }

  private noteAt(scopeId: string, file: { path: string; category: string }): KnowledgeNote {
    const absolute = join(this.dir, file.path)
    const { fields, body } = parseNote(readFileSync(absolute, 'utf8'))
    const updated = Date.parse(fields.get('updated') ?? '')
    const source = fields.get('source')
    const category = fields.get('category')
    return {
      id: fields.get('perkos-id') ?? `p-${createHash('sha1').update(file.path).digest('hex').slice(0, 16)}`,
      scopeId,
      title: basename(file.path).replace(/\.md$/i, ''),
      category: category === undefined || category === '' ? file.category : categoryOf(category),
      path: file.path,
      updatedAt: Number.isFinite(updated) ? updated : statSync(absolute).mtimeMs,
      ...(source === undefined || source === '' ? {} : { source }),
      excerpt: excerptOf(body),
      body,
    }
  }

  private all(scopeId: string): KnowledgeNote[] {
    this.plan(scopeId)
    const folder = this.locate(scopeId)
    if (folder === undefined) return []
    return this.files(folder).flatMap(file => {
      try {
        return [this.noteAt(scopeId, file)]
      } catch {
        // A file that vanished or cannot be read is skipped until it can.
        return []
      }
    }).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * @param scopeId - `global` or `project:<id>`.
   * @returns the scope's notes, newest first.
   */
  notes(scopeId: string): KnowledgeNoteView[] {
    return this.all(scopeId).map(({ body: _body, ...view }) => view)
  }

  /**
   * @param scopeId - the scope.
   * @param noteId - the note.
   * @returns the note with its text.
   */
  read(scopeId: string, noteId: string): KnowledgeNote {
    const note = this.all(scopeId).find(each => each.id === noteId)
    if (note === undefined) throw new Error('That note is gone. It may have been moved or deleted in the folder.')
    return note
  }

  /**
   * @param scopeId - the scope.
   * @returns its overview (`_index.md` without its frontmatter), made when it did not exist.
   */
  overview(scopeId: string): string {
    const folder = this.ensure(scopeId)
    return parseNote(readFileSync(join(this.dir, folder, INDEX), 'utf8')).body
  }

  /**
   * Write a note: a new one, or the one with this id. A new title renames the
   * file, and a new category moves it to that category's folder.
   * @param scopeId - the scope.
   * @param draft - the note.
   * @param source - who wrote it: `person`, `task:<id>`, `agent:<id>`.
   * @returns the note as a list shows it.
   */
  write(scopeId: string, draft: KnowledgeDraft, source = 'person'): KnowledgeNoteView {
    const title = fileTitle(draft.title)
    if (draft.title.trim() === '') throw new Error('Give the note a title.')
    if (looksSecret(`${draft.title}\n${draft.body}`)) {
      throw new Error('This note looks like it has a key, a token or a password in it. Keep those in Settings, under Models, where they stay encrypted: notes are plain files that can travel to your other computers.')
    }
    if (draft.id !== undefined && !/^[\w-]{1,80}$/.test(draft.id)) throw new Error('Invalid note id.')
    const folder = this.ensure(scopeId)
    const existing = draft.id === undefined ? undefined : this.all(scopeId).find(each => each.id === draft.id)
    const category = categoryOf(draft.category ?? existing?.category)
    const fields = existing === undefined ? new Map<string, string>() : parseNote(readFileSync(join(this.dir, existing.path), 'utf8')).fields
    fields.set('perkos-id', existing?.id ?? draft.id ?? randomUUID())
    fields.set('category', category)
    fields.set('source', existing?.source ?? source)
    fields.set('updated', new Date().toISOString())
    const place = category === PLAIN ? folder : join(folder, category)
    let path = existing !== undefined && dirname(existing.path) === place && existing.title === title ? existing.path : join(place, `${title}.md`)
    for (let n = 2; path !== existing?.path && existsSync(join(this.dir, path)); n++) path = join(place, `${title} ${n}.md`)
    const body = draft.body.endsWith('\n') ? draft.body : `${draft.body}\n`
    writeText(join(this.dir, path), formatNote({ fields, body }))
    if (existing !== undefined && existing.path !== path) rmSync(join(this.dir, existing.path), { force: true })
    this.ctx.emit('knowledge/changed', scopeId)
    const { body: _body, ...view } = this.noteAt(scopeId, { path, category })
    return view
  }

  /**
   * Move a note to the folder's trash (`.trash`, as Obsidian does).
   * @param scopeId - the scope.
   * @param noteId - the note.
   */
  remove(scopeId: string, noteId: string): void {
    const note = this.read(scopeId, noteId)
    let target = join(this.dir, '.trash', note.path)
    if (existsSync(target)) target = target.replace(/\.md$/i, ` ${Date.now()}.md`)
    mkdirSync(dirname(target), { recursive: true })
    renameSync(join(this.dir, note.path), target)
    this.ctx.emit('knowledge/changed', scopeId)
  }

  /**
   * @param scopeId - the scope.
   * @returns its folder's full path, made when it did not exist.
   */
  path(scopeId: string): string {
    return join(this.dir, this.ensure(scopeId))
  }

  /**
   * Keep work the person approved as a Learned note of its project. Approving
   * the same task again updates the same note.
   * @param task - a task with its result.
   * @returns the note, or undefined when the task has no result.
   */
  learn(task: Task): KnowledgeNoteView | undefined {
    if (task.result === undefined || task.result.trim() === '') return undefined
    const approved = new Date().toISOString().slice(0, 10)
    return this.write(`project:${task.projectId}`, {
      id: `task-${task.id}`,
      title: task.name,
      category: LEARNED,
      body: `${task.result.trim()}\n\n---\nApproved on ${approved}${task.prompt.trim() === '' ? '' : `. The task: ${task.prompt.trim().slice(0, 400)}`}\n`,
    }, `task:${task.id}`)
  }

  /** Like `learn`, for work that may not fit in a note; a failure here never stops an approval. */
  tryLearn(task: Task): void {
    try {
      this.learn(task)
    } catch (error) {
      // Such as a result that looks like it holds a key: the approval stands, the note is skipped.
      console.warn(`[knowledge] could not keep "${task.name}": ${reasonOf(error)}`)
    }
  }

  /**
   * The whole scope as one Markdown document an agent elsewhere can take in:
   * the overview, then every note grouped by category, largest category first.
   * @param scopeId - the scope.
   * @returns the document.
   */
  export(scopeId: string): string {
    const { label } = this.plan(scopeId)
    const overview = this.locate(scopeId) === undefined ? '' : this.overview(scopeId).trim()
    const notes = this.all(scopeId)
    const groups = new Map<string, KnowledgeNote[]>()
    for (const note of notes) groups.set(note.category, [...(groups.get(note.category) ?? []), note])
    const parts = [
      `# ${scopeId === GLOBAL_SCOPE ? 'What I know across every business' : `What the team knows about ${label}`}`,
      '',
      overview.replace(/^#\s+.*\n+/, ''),
      '',
    ]
    for (const [category, items] of [...groups].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
      parts.push(`## ${category}`, '')
      for (const note of items.sort((a, b) => a.title.localeCompare(b.title))) parts.push(`### ${note.title}`, '', note.body.trim(), '')
    }
    return `${parts.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
  }

  /**
   * A scope's notes as a short list an agent reads with its instructions.
   * @param scopeId - the scope.
   * @param heading - the line that introduces it.
   * @returns the list, or empty when the scope has no notes.
   */
  brief(scopeId: string, heading: string): string {
    let notes: KnowledgeNoteView[]
    try {
      notes = this.notes(scopeId)
    } catch {
      return ''
    }
    if (notes.length === 0) return ''
    const lines: string[] = []
    let size = heading.length
    for (const note of notes) {
      const line = `- ${note.category} · ${note.title}${note.excerpt === '' ? '' : `: ${note.excerpt}`}`
      if (size + line.length > BRIEF_CHARS) {
        lines.push(`- …and ${notes.length - lines.length} more in the knowledge folder.`)
        break
      }
      lines.push(line)
      size += line.length + 1
    }
    return [heading, ...lines].join('\n')
  }
}
