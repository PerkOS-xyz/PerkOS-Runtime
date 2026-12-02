import { type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowLeft, Check, Copy, FolderOpen, Info, List, Network, PencilLine, Plus, Trash2 } from 'lucide-react'
import type { CoreEvent, KnowledgeNote, KnowledgeNoteView, KnowledgePrivacy, KnowledgeScope } from '../../../shared/contract'
import { handbookForReading } from '../../../shared/handbook'
import { HANDBOOK_VERSION } from '../../../shared/handbook-text'
import { noteLabel } from '../../../shared/knowledge-privacy'
import { AnswerText } from '../chat/Conversation'
import { BrainGraph, type BrainScope } from './BrainGraph'
import { HomeCardFrame } from '../home/HomeCard'
import { categoryHue } from './categories'
import { KnowledgeSummary } from './KnowledgeSummary'
import { useOnDevice } from '../remote/device'

export { categoryHue }

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

/** Categories offered when writing a note; any other name works too. */
const SUGGESTED: Record<KnowledgeScope['kind'], string[]> = {
  global: ['People', 'Businesses', 'Tools', 'Preferences', 'Learned'],
  project: ['Goal', 'Decisions', 'Customers', 'Competitors', 'Voice', 'Stack', 'Learned', 'Questions'],
}

/** What the empty fields suggest, per scope. */
const EXAMPLE: Record<KnowledgeScope['kind'], { title: string; category: string }> = {
  global: { title: 'Ana Ruiz', category: 'People' },
  project: { title: 'Corner Bistro', category: 'Competitors' },
}

/** A note's text as it reads: links to other notes (`[[Menu]]`, `[[Menu|the menu]]`) show as their words. */
const readable = (body: string): string => body.replace(
  /\[\[([^\[\]|\r\n]+)(?:\|([^\[\]\r\n]*))?\]\]/g,
  (_match, title: string, label?: string) => label ?? title,
)

const RELATIONSHIPS = [
  ['links', 'Links'],
  ['related', 'Related tasks'],
  ['backlinks', 'Linked from'],
] as const

function ago(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours} h ago` : new Date(at).toLocaleDateString()
}

function sourceLabel(source: string | undefined): string {
  if (source === undefined || source === 'person') return 'by you'
  if (source.startsWith('task:')) return 'from approved work'
  if (source.startsWith('agent:')) return 'by an agent'
  return source
}

/**
 * A knowledge scope, as a brain or as a list. The brain places the scope at
 * the center of a sphere with its categories, notes and, on Home, projects.
 * A card beside it shows the categories
 * as chips, the notes as facts, and the whole brain to copy for an agent. The
 * list shows the notes newest first. A note opens to read or edit; notes are
 * Markdown files in this computer's knowledge folder.
 */
export function KnowledgeView({ scope, lead, compact = false, onOpenProject, onBrowse }: {
  scope: Pick<KnowledgeScope, 'id' | 'kind' | 'label'>
  /** What sits above the notes in the list, such as the projects on Home. */
  lead?: ReactNode
  compact?: boolean
  /** On Home: open a project's knowledge from its hub in the brain. */
  onOpenProject?: (projectId: string, orgId: string) => void
  /** Show the summary in the Home card and open the knowledge panel on request. */
  onBrowse?: () => void
}) {
  const onDevice = useOnDevice()
  const [mode, setMode] = useState<'brain' | 'list'>('brain')
  const [satellites, setSatellites] = useState<BrainScope[]>([])
  const [overview, setOverview] = useState('')
  const [copied, setCopied] = useState(false)
  const [exported, setExported] = useState<string | undefined>()
  const [notes, setNotes] = useState<KnowledgeNoteView[] | undefined>()
  const [filter, setFilter] = useState<string | undefined>()
  const [open, setOpen] = useState<KnowledgeNote | undefined>()
  const [privacy, setPrivacy] = useState<KnowledgePrivacy>()
  const [linkedScopes, setLinkedScopes] = useState<{ note: KnowledgeNote; scopes: BrainScope[] }>()
  const [draft, setDraft] = useState<{ id?: string; title: string; category: string; body: string } | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [accepting, setAccepting] = useState(false)
  /** The handbook Sparky is given about this app, shown as it is: it comes with the app and is not a note. */
  const [about, setAbout] = useState(false)

  const load = useCallback((): void => {
    window.perkos.knowledge.notes(scope.id).then(setNotes, (failure: unknown) => setError(reason(failure)))
  }, [scope.id])
  useEffect(() => {
    setNotes(undefined)
    setOpen(undefined)
    setAbout(false)
    setDraft(undefined)
    setFilter(undefined)
    setExported(undefined)
    load()
    window.perkos.knowledge.overview(scope.id).then(text => setOverview(text.replace(/^#[^\n]*\n+/, '').split(/\n\s*\n/)[0]?.trim() ?? ''), () => setOverview(''))
    return window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'knowledge' && (event.scopeId === scope.id || event.scopeId === '*')) load()
    })
  }, [scope.id, load])

  const openScopeId = open?.scopeId
  useEffect(() => {
    if (openScopeId !== 'global') return
    let awaiting = true
    void window.perkos.knowledge.privacy?.().then(labels => {
      if (awaiting) setPrivacy(labels)
    }, () => undefined)
    const unsubscribe = window.perkos.onEvent(event => {
      if (event.type !== 'knowledge/privacy') return
      awaiting = false
      setPrivacy(event.privacy)
    })
    return () => {
      awaiting = false
      unsubscribe()
      setPrivacy(undefined)
    }
  }, [openScopeId])

  // On Home the brain shows every project around the global center.
  useEffect(() => {
    if (scope.kind !== 'global') return
    const gather = (): void => {
      void window.perkos.knowledge.scopes().then(async all => {
        const projects = all.filter(item => item.kind === 'project')
        const loaded = await Promise.all(projects.map(async item => ({ scope: item, notes: await window.perkos.knowledge.notes(item.id).catch(() => []) })))
        setSatellites(loaded)
      }).catch(() => undefined)
    }
    gather()
    return window.perkos.onEvent((event: CoreEvent) => {
      if ((event.type === 'knowledge' && event.scopeId !== scope.id) || event.type === 'projects') gather()
    })
  }, [scope.id, scope.kind])

  useEffect(() => {
    if (open === undefined) return
    const scopeIds = new Set(RELATIONSHIPS.flatMap(([key]) => (open[key] ?? []).map(target => target.scopeId)))
    scopeIds.delete(scope.id)
    if (scopeIds.size === 0) return
    let active = true
    void window.perkos.knowledge.scopes().then(async all => {
      const available = await Promise.all(all.filter(item => scopeIds.has(item.id)).map(async item => ({
        scope: item,
        notes: await window.perkos.knowledge.notes(item.id).catch(() => []),
      })))
      if (active) setLinkedScopes({ note: open, scopes: available })
    }).catch((failure: unknown) => { if (active) setError(reason(failure)) })
    return () => { active = false }
  }, [open, scope.id])

  const copy = async (): Promise<void> => {
    setError(undefined)
    let text: string
    try {
      text = await window.perkos.knowledge.export(scope.id)
    } catch (failure) {
      setError(reason(failure))
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2400)
    } catch {
      // No clipboard here (a page served over plain http): the text shows to copy by hand.
      setExported(text)
    }
  }

  const categories = useMemo(() => {
    const counts = new Map<string, number>()
    for (const note of notes ?? []) counts.set(note.category, (counts.get(note.category) ?? 0) + 1)
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  }, [notes])
  const shown = (notes ?? []).filter(note => filter === undefined || note.category === filter)
  const suggestions = [...new Set([...categories.map(([category]) => category), ...SUGGESTED[scope.kind]])]

  const read = (note: KnowledgeNoteView): void => {
    setError(undefined)
    setConfirmDelete(false)
    setAbout(false)
    window.perkos.knowledge.read(note.scopeId, note.id).then(setOpen, (failure: unknown) => setError(reason(failure)))
  }
  const save = (): void => {
    if (draft === undefined) return
    setError(undefined)
    const targetScope = open?.scopeId ?? scope.id
    window.perkos.knowledge.write(targetScope, { ...(draft.id === undefined ? {} : { id: draft.id }), title: draft.title, category: draft.category, body: draft.body })
      .then(async saved => {
        setDraft(undefined)
        setOpen(await window.perkos.knowledge.read(targetScope, saved.id))
        load()
      }, (failure: unknown) => setError(reason(failure)))
  }
  const remove = (note: KnowledgeNote): void => {
    window.perkos.knowledge.remove(note.scopeId, note.id).then(() => {
      setOpen(undefined)
      setConfirmDelete(false)
      load()
    }, (failure: unknown) => setError(reason(failure)))
  }
  const accept = async (note: KnowledgeNote, revision: string): Promise<void> => {
    setAccepting(true)
    setError(undefined)
    try {
      const accepted = await window.perkos.knowledge.accept(note.scopeId, note.id, revision)
      setOpen(current => current === note ? accepted : current)
      load()
    } catch (failure) {
      setError(reason(failure))
    } finally {
      setAccepting(false)
    }
  }
  const pendingRevision = open?.review?.pendingRevision
  const computer = open?.review?.computer
  const noteSource = open?.review === undefined ? sourceLabel(open?.source)
    : computer === undefined ? 'Previously synced · origin unknown' : `Synced from ${computer.name ?? computer.id}`

  const chip = (category: string, count: number) => (
    <button
      key={category}
      type="button"
      className="kn-chip"
      aria-pressed={filter === category}
      style={{ '--hue': categoryHue(category) } as CSSProperties}
      onClick={() => setFilter(current => (current === category ? undefined : category))}
    >
      <i aria-hidden="true" />{category}<b>{count}</b>
    </button>
  )

  const content = (
    <div className={onBrowse === undefined ? 'kn' : 'kn home-knowledge'} data-compact={compact}>
      {onBrowse === undefined && <header className="kn-head">
        <div>
          <h2>{scope.kind === 'global' ? 'Global knowledge' : `${scope.label} knowledge`}</h2>
          <p>{scope.kind === 'global'
            ? 'What Sparky and every agent know across your businesses. Each agent reads it with every message.'
            : 'What the team knows and decided here. Approved work lands in Learned, and the project\'s agents read it.'}</p>
        </div>
        <div className="kn-actions">
          <div className="kn-mode" role="group" aria-label="Show as">
            <button type="button" aria-pressed={mode === 'brain'} onClick={() => setMode('brain')}><Network aria-hidden="true" />Brain</button>
            <button type="button" aria-pressed={mode === 'list'} onClick={() => setMode('list')}><List aria-hidden="true" />List</button>
          </div>
          <button type="button" className="ghost icon-label" onClick={() => void window.perkos.knowledge.open(scope.id).catch((failure: unknown) => setError(reason(failure)))} title="Show the Markdown files in the file manager">
            <FolderOpen aria-hidden="true" />Show folder
          </button>
          {/* The handbook is about the app, the same for every business: it sits with the Global knowledge. */}
          {scope.kind === 'global' && (
            <button type="button" className="ghost icon-label" aria-pressed={about} onClick={() => setAbout(shown => !shown)} title="What Sparky is told about this app">
              <Info aria-hidden="true" />About PerkOS
            </button>
          )}
          <button type="button" className="primary icon-label" onClick={() => { setOpen(undefined); setAbout(false); setDraft(writing => writing ?? { title: '', category: filter ?? '', body: '' }) }}>
            <Plus aria-hidden="true" />New note
          </button>
        </div>
      </header>}
      {error !== undefined && <p className="error-line kn-error" role="alert">{error}</p>}

      {/* About PerkOS shows over whatever is open and gives it back: a note being written is not thrown away. */}
      {about
        ? (
          <article className="kn-note kn-about">
            <button type="button" className="kn-back" onClick={() => setAbout(false)}><ArrowLeft aria-hidden="true" />Back</button>
            <span className="kn-note-category"><i aria-hidden="true" />Comes with the app</span>
            <h3>About PerkOS</h3>
            <p className="kn-note-meta">What Sparky is told about this app, so he can answer your questions about it. Read only · version {HANDBOOK_VERSION}</p>
            <div className="kn-note-body"><AnswerText text={handbookForReading()} /></div>
          </article>
        )
        : draft !== undefined
        ? (
          <form className="kn-editor" onSubmit={event => { event.preventDefault(); save() }}>
            <div className="kn-editor-row">
              <div className="field">
                <label htmlFor="kn-title">Title</label>
                <input id="kn-title" value={draft.title} maxLength={80} autoFocus placeholder={EXAMPLE[scope.kind].title} onChange={event => setDraft({ ...draft, title: event.target.value })} />
              </div>
              <div className="field">
                <label htmlFor="kn-category">Category</label>
                <input id="kn-category" value={draft.category} maxLength={40} list="kn-categories" placeholder={EXAMPLE[scope.kind].category} onChange={event => setDraft({ ...draft, category: event.target.value })} />
                <datalist id="kn-categories">{suggestions.map(each => <option key={each} value={each} />)}</datalist>
              </div>
            </div>
            <div className="field kn-body">
              <label htmlFor="kn-body">Note</label>
              <textarea id="kn-body" value={draft.body} placeholder="What to remember, in plain words. Markdown works." onChange={event => setDraft({ ...draft, body: event.target.value })} />
            </div>
            <div className="kn-editor-actions">
              <button type="submit" className="primary" disabled={draft.title.trim() === ''}>Save</button>
              <button type="button" className="ghost" onClick={() => setDraft(undefined)}>Cancel</button>
            </div>
          </form>
        )
        : open !== undefined
        ? (
          <article className="kn-note" style={{ '--hue': categoryHue(open.category) } as CSSProperties}>
            <button type="button" className="kn-back" onClick={() => setOpen(undefined)}><ArrowLeft aria-hidden="true" />{onBrowse === undefined ? 'All notes' : 'Back to summary'}</button>
            <span className="kn-note-category"><i aria-hidden="true" />{open.category}</span>
            <h3>{open.title}</h3>
            <p className="kn-note-meta">{noteSource} · {ago(open.updatedAt)} · <code>{open.path}</code></p>
            {open.scopeId === 'global' && privacy !== undefined && noteLabel(privacy, open) === 'private' &&
              <p className="kn-note-meta">Private · Stays on this computer.</p>}
            {pendingRevision !== undefined && <p className="kn-note-meta">Agents on this computer see this note as quoted information until you accept this version.</p>}
            <div className="kn-note-body"><AnswerText text={readable(open.body.trim())} /></div>
            {RELATIONSHIPS.map(([key, heading]) => {
              const targets = (open[key] ?? []).flatMap(target => {
                const external = linkedScopes?.note === open
                  ? linkedScopes.scopes.find(item => item.scope.id === target.scopeId)
                  : undefined
                const source = target.scopeId === scope.id ? { scope, notes } : external
                const note = source?.notes?.find(item => item.id === target.id)
                if (source === undefined || note === undefined) return []
                const label = target.scopeId === open.scopeId ? undefined : source.scope.label
                return [{ note, label }]
              })
              return targets.length > 0 && (
                <section key={key} className="kn-note-links">
                  <h4>{heading}</h4>
                  <ul className="kn-list">
                    {targets.map(({ note, label }) => (
                      <li key={`${note.scopeId}:${note.id}`} style={{ '--hue': categoryHue(note.category) } as CSSProperties}>
                        <button type="button" className="kn-row" onClick={() => read(note)}>
                          <i aria-hidden="true" />
                          <span className="kn-row-title">{note.title}</span>
                          {label !== undefined && <span className="kn-row-meta">{label}</span>}
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )
            })}
            <footer className="kn-note-actions">
              {pendingRevision !== undefined && !onDevice && <button type="button" className="primary" disabled={accepting} onClick={() => void accept(open, pendingRevision)}>Accept note</button>}
              <button type="button" className="ghost icon-label" onClick={() => setDraft({ id: open.id, title: open.title, category: open.category, body: open.body })}><PencilLine aria-hidden="true" />Edit</button>
              {confirmDelete
                ? (
                  <span className="kn-confirm">
                    Move it to the trash?
                    <button type="button" className="danger" onClick={() => remove(open)}>Move to trash</button>
                    <button type="button" className="ghost" onClick={() => setConfirmDelete(false)}>Keep</button>
                  </span>
                )
                : <button type="button" className="ghost icon-label" onClick={() => setConfirmDelete(true)}><Trash2 aria-hidden="true" />Delete</button>}
            </footer>
          </article>
        )
        : onBrowse !== undefined
        ? notes === undefined
          ? error === undefined && <p className="kn-empty">Loading…</p>
          : <KnowledgeSummary notes={notes} projects={satellites} onNote={read} formatUpdated={ago} />
        : mode === 'brain' && notes !== undefined && (notes.length > 0 || satellites.length > 0)
        ? (
          <div className="kn-brain">
            <BrainGraph
              center={{ scope, notes }}
              satellites={satellites}
              {...(filter === undefined ? {} : { focus: filter })}
              onCategory={(scopeId, category) => {
                if (scopeId === scope.id) setFilter(current => (current === category ? undefined : category))
                else {
                  const hub = satellites.find(item => item.scope.id === scopeId)?.scope
                  if (hub?.projectId !== undefined && hub.orgId !== undefined) onOpenProject?.(hub.projectId, hub.orgId)
                }
              }}
              onNote={(scopeId, noteId) => {
                const source = scopeId === scope.id ? notes : satellites.find(item => item.scope.id === scopeId)?.notes
                const note = source?.find(item => item.id === noteId)
                if (note !== undefined) read(note)
              }}
              onScope={hub => {
                if (hub.projectId !== undefined && hub.orgId !== undefined) onOpenProject?.(hub.projectId, hub.orgId)
              }}
            />
            {onBrowse === undefined && <aside className="kn-card" aria-label={`${scope.label} brain`}>
              <div className="kn-card-head">
                <span className="kn-card-mark" data-kind={scope.kind} aria-hidden="true" />
                <div>
                  <h3>{scope.kind === 'global' ? 'Global' : scope.label}</h3>
                  <p>{scope.kind === 'global' ? `${notes.length} ${notes.length === 1 ? 'note' : 'notes'} here, and ${satellites.length} ${satellites.length === 1 ? 'project' : 'projects'} around` : `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`}</p>
                </div>
              </div>
              {overview !== '' && <p className="kn-card-overview">{overview}</p>}
              {categories.length > 0 && (
                <div className="kn-chips" role="group" aria-label="Categories">
                  {categories.map(([category, count]) => chip(category, count))}
                </div>
              )}
              <ol className="kn-facts">
                {shown.slice(0, 40).map(note => (
                  <li key={note.id} style={{ '--hue': categoryHue(note.category) } as CSSProperties}>
                    <button type="button" onClick={() => read(note)}>
                      <span className="kn-fact">{note.excerpt === '' ? note.title : note.excerpt}</span>
                      <span className="kn-fact-kind"><i aria-hidden="true" />{note.category} · {note.title}{note.review?.pendingRevision !== undefined && ' · Awaiting acceptance'}</span>
                    </button>
                  </li>
                ))}
                {notes.length === 0 && <li className="kn-facts-empty">No notes in this scope yet. The projects around keep their own.</li>}
              </ol>
              {exported !== undefined
                ? (
                  <div className="kn-export">
                    <span>Copy it from here:</span>
                    <textarea readOnly value={exported} onFocus={event => event.currentTarget.select()} />
                    <button type="button" className="ghost" onClick={() => setExported(undefined)}>Done</button>
                  </div>
                )
                : (
                  <button type="button" className="primary kn-copy" onClick={() => void copy()} disabled={notes.length === 0} title="The whole brain as one Markdown text, for an agent anywhere">
                    {copied ? <><Check aria-hidden="true" />Copied</> : <><Copy aria-hidden="true" />Copy brain for your agent</>}
                  </button>
                )}
            </aside>}
          </div>
        )
        : (
          <div className="kn-scroll">
            {lead}
            {notes === undefined
              ? <p className="kn-empty">Loading…</p>
              : notes.length === 0
              ? (
                <div className="kn-empty">
                  <b>Nothing here yet.</b>
                  <span>{scope.kind === 'global'
                    ? 'Write what every agent should know: the people you work with, your tools, how you like things done.'
                    : 'Approved work lands here by itself. Add what the team decided, who the customers are, the competitors.'}</span>
                </div>
              )
              : (
                <>
                  <div className="kn-chips" role="group" aria-label="Categories">
                    <button type="button" className="kn-chip kn-chip-all" aria-pressed={filter === undefined} onClick={() => setFilter(undefined)}>All<b>{notes.length}</b></button>
                    {categories.map(([category, count]) => chip(category, count))}
                  </div>
                  <ul className="kn-list">
                    {shown.map((note, index) => (
                      <li key={note.id} style={{ '--hue': categoryHue(note.category), animationDelay: `${Math.min(index, 12) * 25}ms` } as CSSProperties}>
                        <button type="button" className="kn-row" onClick={() => read(note)}>
                          <i aria-hidden="true" />
                          <span className="kn-row-text">
                            <span className="kn-row-title">{note.title}</span>
                            {note.excerpt !== '' && <span className="kn-row-excerpt">{note.excerpt}</span>}
                          </span>
                          <span className="kn-row-meta">{note.category} · {note.review?.pendingRevision === undefined ? ago(note.updatedAt) : 'Awaiting acceptance'}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </>
              )}
          </div>
        )}
    </div>
  )
  if (onBrowse === undefined) return content
  const total = (notes?.length ?? 0) + satellites.reduce((sum, item) => sum + item.notes.length, 0)
  return (
    <HomeCardFrame
      title="Knowledge graph"
      summary={notes === undefined ? undefined : `${total} ${total === 1 ? 'note' : 'notes'}`}
      overview={content}
      action={<button type="button" className="ghost" onClick={onBrowse}>Browse knowledge</button>}
      details={<div className="home-knowledge-detail"><KnowledgeView scope={scope} {...(onOpenProject === undefined ? {} : { onOpenProject })} /></div>}
    />
  )
}
