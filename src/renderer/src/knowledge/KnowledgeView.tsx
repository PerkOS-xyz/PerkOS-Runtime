import { type CSSProperties, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, ChevronDown, Copy, FolderOpen, Info, List, Network, PencilLine, Plus, Trash2 } from 'lucide-react'
import { DEFAULT_KNOWLEDGE_PRIVACY, type CoreEvent, type KnowledgeNote, type KnowledgeNoteView, type KnowledgePrivacy, type KnowledgePrivacyLabel, type KnowledgePrivacyTarget, type KnowledgeScope, type NodeView } from '../../../shared/contract'
import { linkedKnowledge } from '../../../shared/client'
import { businessScope, noteLabel, strictestLabel } from '../../../shared/knowledge-privacy'
import { handbookForReading } from '../../../shared/handbook'
import { HANDBOOK_VERSION } from '../../../shared/handbook-text'
import { AnswerText } from '../chat/Conversation'
import { BrainGraph, type BrainScope } from './BrainGraph'
import { HomeCardFrame } from '../home/HomeCard'
import { categoryHue } from './categories'
import { KnowledgeSummary } from './KnowledgeSummary'
import { useOnDevice } from '../remote/device'

export { categoryHue }

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

const PRIVACY = {
  private: { title: 'Private', detail: 'Local model routes only' },
  trusted: { title: 'Trusted', detail: 'This computer’s trusted model routes' },
  open: { title: 'Open', detail: 'Any model route' },
} satisfies Record<KnowledgePrivacyLabel, { title: string; detail: string }>

type ScopeTitle = Pick<KnowledgeScope, 'id' | 'kind' | 'label' | 'orgId' | 'privacyLabel'>
type PrivacyChoice = { target: KnowledgePrivacyTarget; name: string; assigned: KnowledgePrivacyLabel; effective: KnowledgePrivacyLabel }

type KnowledgePrivateSyncView = {
  label: KnowledgePrivacyLabel
  computers: Array<{ id: string; name: string; chosen: boolean }>
  revoked: Array<{ id: string; name: string; pending: boolean; queued: boolean }>
  removed: Array<{ id: string; name: string }>
  failures: Array<{ id: string; message: string }>
}

type ScopeRecoveryStatus = { needed: boolean; needsIdentity: boolean; computers: Array<{ id: string; name: string }> }

function ScopeRecovery({ scopeId, onRecovered }: { scopeId: string; onRecovered: () => void }) {
  const [view, setView] = useState<ScopeRecoveryStatus>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string>()
  const [error, setError] = useState<string>()
  const recovery = window.perkos.nodes
  const load = useCallback(() => recovery.call('', 'knowledge.recoveryStatus', [scopeId]) as Promise<ScopeRecoveryStatus>, [recovery, scopeId])

  useEffect(() => {
    let live = true
    const refresh = () => void load().then(status => {
      if (live) setView(status)
    }, (failure: unknown) => {
      if (live) setError(reason(failure))
    })
    refresh()
    const off = window.perkos.onEvent(event => {
      if (event.type === 'nodes' || event.type === 'remote') refresh()
    })
    return () => { live = false; off() }
  }, [load])

  const run = async (method: string, args: string[], done: string, initial?: string) => {
    setBusy(true)
    setError(undefined)
    setNotice(initial)
    try {
      await recovery.call('', method, [scopeId, ...args])
      if (method === 'knowledge.recoverFromCopy') onRecovered()
      setNotice(done)
      setView(await load())
    } catch (failure) {
      setNotice(undefined)
      setError(reason(failure))
    } finally {
      setBusy(false)
    }
  }

  return <details className="kn-note-meta" open={view?.needed ? true : undefined}>
    <summary>Private key recovery</summary>
    {view?.needed && <p>The key for this scope is missing. Choose a computer holding a recovery copy.</p>}
    {view?.needed && view.needsIdentity && <button type="button" className="ghost" disabled={busy}
      onClick={() => void run('knowledge.prepareRecoveryIdentity', [], 'Restart Runtime here. On the computer holding the copy, remove the old link and approve a new link.')}>
      Replace missing link keys
    </button>}
    {view?.computers.length === 0 && <p>No eligible computer is online. Connect an updated computer you own.</p>}
    {view?.computers.map(({ id, name }) => <div key={id}>
      <button type="button" className="ghost" disabled={busy} onClick={() => void run(
        view.needed ? 'knowledge.recoverFromCopy' : 'knowledge.saveRecoveryCopy', [id],
        view.needed ? 'Private key restored.' : 'Encrypted recovery copy saved.',
        'Confirm the request on the selected computer.',
      )}>
        {view.needed ? `Recover from ${name}` : `Save recovery copy on ${name}`}
      </button>
    </div>)}
    {notice && <p role="status">{notice}</p>}
    {error && <p className="error-line" role="alert">{error}</p>}
  </details>
}

function ScopePrivacy({ scopeId }: { scopeId: string }) {
  const [sync, setSync] = useState<KnowledgePrivateSyncView>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const nodes = window.perkos.nodes
  const privateSync = useCallback(() => nodes.call('', 'knowledge.privateSync', [scopeId]) as Promise<KnowledgePrivateSyncView>, [nodes, scopeId])

  useEffect(() => {
    if (nodes?.call === undefined) return
    let active = true
    const load = () => void privateSync().then(view => {
      if (active) setSync(view)
    }, (failure: unknown) => {
      if (active) setError(reason(failure))
    })
    load()
    const off = window.perkos.onEvent(event => {
      if (event.type === 'knowledge/privacy' || event.type === 'nodes' || event.type === 'remote'
        || (event.type === 'knowledge' && (event.scopeId === scopeId || event.scopeId === '*'))) load()
    })
    return () => { active = false; off() }
  }, [nodes, privateSync, scopeId])

  const save = async (change: () => Promise<KnowledgePrivateSyncView>) => {
    setSaving(true)
    setError(undefined)
    try {
      setSync(await change())
    } catch (failure) {
      setError(reason(failure))
    } finally {
      setSaving(false)
    }
  }

  const failures = sync?.failures ?? []
  if (sync?.label !== 'private' && !sync?.revoked.length && !sync?.removed.length && failures.length === 0 && error === undefined) return null
  return <>
    {sync?.label === 'private' && <details className="kn-note-meta">
      <summary>Private sync</summary>
      {scopeId === 'global' && <p>Private Global notes stay on this computer.</p>}
      {scopeId !== 'global' && <fieldset disabled={saving}>
        <legend>Sync this Private scope to</legend>
        <div>This computer</div>
        {sync.computers.map(computer => <div key={computer.id}>
          <label>
            <input type="checkbox" checked={computer.chosen} onChange={event => {
              const checked = event.currentTarget.checked
              const chosen = sync.computers.filter(each => each.id === computer.id ? checked : each.chosen).map(each => each.id)
              void save(() => nodes.call('', 'knowledge.setPrivateSync', [scopeId, chosen]) as Promise<KnowledgePrivateSyncView>)
            }} />{' '}{computer.name}
          </label>
        </div>)}
      </fieldset>}
    </details>}
    {error !== undefined && <p className="error-line" role="alert">{error}</p>}
    {failures.map(({ id, message }) => <p className="error-line" role="alert" key={id}>{message}</p>)}
    {sync !== undefined && (sync.revoked.length > 0 || sync.removed.length > 0) && <div role="status">
      {sync.revoked.map(computer => <p className="kn-note-meta" key={computer.id}>{computer.pending
        ? `The Private copy will be removed from ${computer.name} at its next sync.${computer.queued ? ' Sharing will resume after removal is confirmed.' : ''}`
        : `The Private copy was removed from ${computer.name}.`}</p>)}
      {sync.removed.map(computer => <p className="kn-note-meta" key={computer.id}>The Private copy shared by {computer.name} was removed from this computer.</p>)}
    </div>}
  </>
}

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
export function KnowledgeView({ scope, lead, compact = false, onOpenProject, onBrowse, linkedComputer }: {
  scope: ScopeTitle
  /** What sits above the notes in the list, such as the projects on Home. */
  lead?: (scopes: KnowledgeScope[], scopeChip: (item: ScopeTitle) => ReactNode) => ReactNode
  compact?: boolean
  linkedComputer?: Pick<NodeView, 'id' | 'name' | 'state'>
  /** On Home: open a project's knowledge from its hub in the brain. */
  onOpenProject?: (projectId: string, orgId: string) => void
  /** Show the summary in the Home card and open the knowledge panel on request. */
  onBrowse?: () => void
}) {
  const onDevice = useOnDevice()
  const linkedId = linkedComputer?.id
  const online = linkedComputer?.state !== 'offline'
  const knowledge = useMemo(() => linkedId === undefined ? window.perkos.knowledge : linkedKnowledge(window.perkos, linkedId), [linkedId])
  const readOnly = onDevice || linkedId !== undefined
  const readOnlyReason = linkedComputer === undefined
    ? 'Change privacy labels in PerkOS on the computer itself.'
    : `Change privacy labels in PerkOS on ${linkedComputer.name}.`
  const reasonId = useId()
  const privacyTitle = useId()
  const privacyDialog = useRef<HTMLDialogElement>(null)
  const listRequest = useRef(0)
  const noteRequest = useRef(0)
  const [privacy, setPrivacy] = useState<KnowledgePrivacy>()
  const [scopes, setScopes] = useState<KnowledgeScope[]>()
  const [choice, setChoice] = useState<PrivacyChoice>()
  const [savingPrivacy, setSavingPrivacy] = useState(false)
  const [privacyError, setPrivacyError] = useState<string>()
  const [mode, setMode] = useState<'brain' | 'list'>('brain')
  const [satellites, setSatellites] = useState<BrainScope[]>([])
  const [overview, setOverview] = useState('')
  const [copied, setCopied] = useState(false)
  const [exported, setExported] = useState<string | undefined>()
  const [notes, setNotes] = useState<KnowledgeNoteView[] | undefined>()
  const [filter, setFilter] = useState<string | undefined>()
  const [open, setOpen] = useState<KnowledgeNote | undefined>()
  const [linkedScopes, setLinkedScopes] = useState<{ note: KnowledgeNote; scopes: BrainScope[] }>()
  const [draft, setDraft] = useState<{ id?: string; scopeId?: string; title: string; category: string; body: string; expected?: Pick<KnowledgeNote, 'path' | 'updatedAt'> } | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [accepting, setAccepting] = useState(false)
  /** The handbook Sparky is given about this app, shown as it is: it comes with the app and is not a note. */
  const [about, setAbout] = useState(false)

  const load = useCallback((): void => {
    const request = ++listRequest.current
    if (!online) return
    void knowledge.notes(scope.id).then(value => {
      if (request !== listRequest.current) return
      setNotes(value)
      setOpen(note => note?.scopeId === scope.id && !value.some(item => item.id === note.id) ? undefined : note)
      setDraft(note => note?.id !== undefined && note.scopeId === scope.id && !value.some(item => item.id === note.id) ? undefined : note)
    }, (failure: unknown) => {
      if (request === listRequest.current) setError(reason(failure))
    })
  }, [knowledge, online, scope.id])
  useEffect(() => {
    setNotes(undefined)
    setOpen(undefined)
    setAbout(false)
    setDraft(undefined)
    setFilter(undefined)
    setExported(undefined)
    setError(undefined)
    load()
    if (online) knowledge.overview(scope.id).then(text => setOverview(text.replace(/^#[^\n]*\n+/, '').split(/\n\s*\n/)[0]?.trim() ?? ''), () => setOverview(''))
    const stop = window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'node/reset' && event.nodeId === linkedId) {
        if (event.sharingChanged) {
          noteRequest.current++
          setOpen(undefined)
          setNotes(undefined)
        }
        load()
      }
      const inner = event.type === 'node/event' && event.nodeId === linkedId ? event.event : linkedId === undefined ? event : undefined
      if (inner?.type === 'knowledge' && (inner.scopeId === scope.id || inner.scopeId === '*')) load()
    })
    return () => { listRequest.current++; noteRequest.current++; stop() }
  }, [scope.id, load, knowledge, linkedId, online])

  const openId = open?.id
  const openScopeId = open?.scopeId
  useEffect(() => {
    if (!online || linkedId === undefined || openId === undefined || openScopeId === undefined) return
    let refresh = 0
    const stop = window.perkos.onEvent(event => {
      if (event.type !== 'node/event' || event.nodeId !== linkedId || event.event.type !== 'knowledge'
          || (event.event.scopeId !== openScopeId && event.event.scopeId !== '*')) return
      const version = ++refresh
      const selection = noteRequest.current
      void knowledge.read(openScopeId, openId).then(note => {
        if (version !== refresh || selection !== noteRequest.current || note.privacyLabel === undefined) return
        setOpen(current => current?.id === openId && current.scopeId === openScopeId && current.privacyLabel !== note.privacyLabel
          ? { ...current, privacyLabel: note.privacyLabel } : current)
      }, () => undefined)
    })
    return () => { refresh++; stop() }
  }, [knowledge, linkedId, online, openId, openScopeId])

  useEffect(() => {
    if (linkedId !== undefined) return
    let current = true
    const stop = window.perkos.onEvent(event => {
      if (event.type !== 'knowledge/privacy') return
      current = false
      setPrivacy(event.privacy)
      setPrivacyError(undefined)
    })
    void window.perkos.knowledge.privacy?.().then(value => {
      if (current) setPrivacy(value)
    }, (failure: unknown) => { if (current) setPrivacyError(reason(failure)) })
    return () => { current = false; stop() }
  }, [linkedId])

  useEffect(() => {
    if (!online) return
    let latest = 0
    const gather = (): void => {
      const request = ++latest
      void knowledge.scopes().then(async all => {
        if (request !== latest) return
        setScopes(all)
        if (scope.kind !== 'global') return
        const projects = all.filter(item => item.kind === 'project')
        const loaded = await Promise.all(projects.map(async item => ({ scope: item, notes: await knowledge.notes(item.id).catch(() => []) })))
        if (request === latest) setSatellites(loaded)
      }).catch(() => undefined)
    }
    gather()
    const stop = window.perkos.onEvent((event: CoreEvent) => {
      if (event.type === 'node/reset' && event.nodeId === linkedId) {
        if (event.sharingChanged) {
          setScopes(undefined)
          setSatellites([])
        }
        gather()
      }
      const inner = event.type === 'node/event' && event.nodeId === linkedId ? event.event : linkedId === undefined ? event : undefined
      if (inner?.type === 'projects' || (inner?.type === 'knowledge' && (linkedId !== undefined || inner.scopeId !== scope.id))) gather()
    })
    return () => { latest++; stop() }
  }, [scope.id, scope.kind, knowledge, linkedId, online])

  useEffect(() => {
    if (open === undefined) return
    const scopeIds = new Set(RELATIONSHIPS.flatMap(([key]) => (open[key] ?? []).map(target => target.scopeId)))
    scopeIds.delete(scope.id)
    if (scopeIds.size === 0) return
    let active = true
    void knowledge.scopes().then(async all => {
      const available = await Promise.all(all.filter(item => scopeIds.has(item.id)).map(async item => ({
        scope: item,
        notes: await knowledge.notes(item.id).catch(() => []),
      })))
      if (active) setLinkedScopes({ note: open, scopes: available })
    }).catch((failure: unknown) => { if (active) setError(reason(failure)) })
    return () => { active = false }
  }, [open, scope.id, knowledge])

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
    const request = ++noteRequest.current
    setError(undefined)
    setConfirmDelete(false)
    setAbout(false)
    knowledge.read(note.scopeId, note.id).then(full => {
      if (request === noteRequest.current) setOpen(full.privacyLabel !== undefined || note.privacyLabel === undefined
        ? full : { ...full, privacyLabel: note.privacyLabel })
    }, (failure: unknown) => {
      if (request === noteRequest.current) setError(reason(failure))
    })
  }
  const save = (): void => {
    if (draft === undefined) return
    setError(undefined)
    const targetScope = draft.scopeId ?? scope.id
    const edit = { id: draft.id, title: draft.title, category: draft.category, body: draft.body, expected: draft.expected }
    window.perkos.knowledge.write(targetScope, edit)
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

  const privacyChip = (target: KnowledgePrivacyTarget, name: string, effective: KnowledgePrivacyLabel | undefined, assigned?: KnowledgePrivacyLabel) => {
    const title = effective === undefined ? 'Unavailable' : PRIVACY[effective].title
    const label = `Privacy for ${name}: ${title}`
    if (readOnly || effective === undefined || assigned === undefined || privacy?.unreadable) {
      return <span className="kn-privacy" data-label={effective} title={readOnly ? readOnlyReason : label} aria-describedby={readOnly ? reasonId : undefined}>{title}</span>
    }
    return <button type="button" className="kn-privacy" data-label={effective} aria-label={label} aria-haspopup="dialog" onClick={() => {
      setPrivacyError(undefined)
      setChoice({ target, name, effective, assigned })
    }}>{title}<ChevronDown aria-hidden="true" /></button>
  }
  const scopeChip = (item: ScopeTitle) => {
    const metadata = scopes?.find(each => each.id === item.id) ?? item
    const assigned = privacy?.scopes[item.id] ?? DEFAULT_KNOWLEDGE_PRIVACY
    const inherited = metadata.orgId === undefined ? undefined : privacy?.scopes[businessScope(metadata.orgId)]
    const effective = linkedId !== undefined ? metadata.privacyLabel
      : privacy?.unreadable ? 'private' : privacy === undefined || (item.kind === 'project' && scopes === undefined) ? undefined : strictestLabel([assigned, inherited])
    return privacyChip({ kind: 'scope', id: item.id }, item.label, effective, assigned)
  }
  const scopeOrg = scopes?.find(each => each.id === scope.id)?.orgId ?? scope.orgId
  const canRecoverScope = privacy !== undefined && !privacy.unreadable
    && strictestLabel([privacy.scopes[scope.id], scopeOrg === undefined ? undefined : privacy.scopes[businessScope(scopeOrg)]]) === 'private'
  const noteChip = (note: KnowledgeNoteView) => {
    const orgId = scopes?.find(each => each.id === note.scopeId)?.orgId
    const effective = linkedId !== undefined ? note.privacyLabel
      : privacy === undefined || (!privacy.unreadable && note.scopeId !== 'global' && scopes === undefined) ? undefined : noteLabel(privacy, note, orgId)
    const assigned = privacy !== undefined && Object.hasOwn(privacy.notes, note.id) ? privacy.notes[note.id] : DEFAULT_KNOWLEDGE_PRIVACY
    return privacyChip({ kind: 'note', id: note.id }, note.title, effective, assigned)
  }
  const changePrivacy = async (label: KnowledgePrivacyLabel): Promise<void> => {
    if (choice === undefined || readOnly || savingPrivacy) return
    setSavingPrivacy(true)
    setPrivacyError(undefined)
    try {
      setPrivacy(await window.perkos.knowledge.setPrivacy(choice.target, label))
      privacyDialog.current?.close()
    } catch (failure) {
      setPrivacyError(reason(failure))
    } finally {
      setSavingPrivacy(false)
    }
  }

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
          <div className="kn-privacy-line"><h2>{scope.kind === 'global' ? 'Global knowledge' : `${scope.label} knowledge`}</h2>{scopeChip(scope)}</div>
          <p>{scope.kind === 'global'
            ? 'What Sparky and your agents can draw on across your businesses.'
            : 'What the team knows and decided here. Approved work lands in Learned.'}</p>
        </div>
        <div className="kn-actions">
          <div className="kn-mode" role="group" aria-label="Show as">
            <button type="button" aria-pressed={mode === 'brain'} onClick={() => setMode('brain')}><Network aria-hidden="true" />Brain</button>
            <button type="button" aria-pressed={mode === 'list'} onClick={() => setMode('list')}><List aria-hidden="true" />List</button>
          </div>
          {linkedId === undefined && <button type="button" className="ghost icon-label" onClick={() => void window.perkos.knowledge.open(scope.id).catch((failure: unknown) => setError(reason(failure)))} title="Show the Markdown files in the file manager">
            <FolderOpen aria-hidden="true" />Show folder
          </button>}
          {/* The handbook is about the app, the same for every business: it sits with the Global knowledge. */}
          {scope.kind === 'global' && (
            <button type="button" className="ghost icon-label" aria-pressed={about} onClick={() => setAbout(shown => !shown)} title="What Sparky is told about this app">
              <Info aria-hidden="true" />About PerkOS
            </button>
          )}
          {linkedId === undefined && <button type="button" className="primary icon-label" onClick={() => { setOpen(undefined); setAbout(false); setDraft(writing => writing ?? { title: '', category: filter ?? '', body: '' }) }}>
            <Plus aria-hidden="true" />New note
          </button>}
        </div>
      </header>}
      {onBrowse !== undefined && <div className="kn-privacy-line">Global knowledge {scopeChip(scope)}</div>}
      {readOnly && <p className="kn-privacy-reason" id={reasonId}>{readOnlyReason}</p>}
      {choice !== undefined && !readOnly && (
        <dialog ref={element => { privacyDialog.current = element; if (element && !element.open) element.showModal() }}
          className="dialog kn-privacy-dialog" aria-labelledby={privacyTitle} onClose={() => setChoice(undefined)}
          onCancel={event => { if (savingPrivacy) event.preventDefault() }}>
          <h2 id={privacyTitle}>Privacy for {choice.name}</h2>
          {choice.assigned !== choice.effective && <p className="dialog-lead">An enclosing scope requires {PRIVACY[choice.effective].title}.</p>}
          <div className="kn-privacy-options">
            {(['private', 'trusted', 'open'] as const).map(label => (
              <button key={label} type="button" className="ghost" aria-pressed={choice.assigned === label} disabled={savingPrivacy} onClick={() => void changePrivacy(label)}>
                <span>{PRIVACY[label].title}</span><small>{PRIVACY[label].detail}</small>
              </button>
            ))}
          </div>
          {privacyError !== undefined && <p className="error-line" role="alert">{privacyError}</p>}
          <div className="dialog-actions"><button type="button" className="ghost" disabled={savingPrivacy} onClick={() => privacyDialog.current?.close()}>Cancel</button></div>
        </dialog>
      )}
      {choice === undefined && privacyError !== undefined && <p className="error-line kn-error" role="alert">{privacyError}</p>}
      {privacy?.unreadable && <p className="error-line kn-error" role="alert">Privacy settings could not be read. Knowledge is treated as Private.</p>}
      {!readOnly && onBrowse === undefined && canRecoverScope && <ScopeRecovery key={scope.id} scopeId={scope.id} onRecovered={() => {
        setError(undefined)
        load()
      }} />}
      {!readOnly && onBrowse === undefined && <ScopePrivacy key={scope.id} scopeId={scope.id} />}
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
            <div className="kn-privacy-line"><h3>{open.title}</h3>{noteChip(open)}</div>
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
                      <li className="kn-privacy-row" key={`${note.scopeId}:${note.id}`} style={{ '--hue': categoryHue(note.category) } as CSSProperties}>
                        <button type="button" className="kn-row" onClick={() => read(note)}>
                          <i aria-hidden="true" />
                          <span className="kn-row-title">{note.title}</span>
                          {label !== undefined && <span className="kn-row-meta">{label}</span>}
                        </button>
                        {noteChip(note)}
                      </li>
                    ))}
                  </ul>
                </section>
              )
            })}
            {linkedId === undefined && <footer className="kn-note-actions">
              {pendingRevision !== undefined && !onDevice && <button type="button" className="primary" disabled={accepting} onClick={() => void accept(open, pendingRevision)}>Accept note</button>}
              <button type="button" className="ghost icon-label" onClick={() => setDraft({ id: open.id, scopeId: open.scopeId, title: open.title, category: open.category, body: open.body, expected: { path: open.path, updatedAt: open.updatedAt } })}><PencilLine aria-hidden="true" />Edit</button>
              {confirmDelete
                ? (
                  <span className="kn-confirm">
                    Move it to the trash?
                    <button type="button" className="danger" onClick={() => remove(open)}>Move to trash</button>
                    <button type="button" className="ghost" onClick={() => setConfirmDelete(false)}>Keep</button>
                  </span>
                )
                : <button type="button" className="ghost icon-label" onClick={() => setConfirmDelete(true)}><Trash2 aria-hidden="true" />Delete</button>}
            </footer>}
          </article>
        )
        : onBrowse !== undefined
        ? notes === undefined
          ? error === undefined && <p className="kn-empty">Loading…</p>
          : <KnowledgeSummary notes={notes} projects={satellites} onNote={read} formatUpdated={ago} scopeChip={scopeChip} noteChip={noteChip} />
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
                  <li className="kn-privacy-row" key={note.id} style={{ '--hue': categoryHue(note.category) } as CSSProperties}>
                    <button type="button" className="kn-fact-row" onClick={() => read(note)}>
                      <span className="kn-fact">{note.excerpt === '' ? note.title : note.excerpt}</span>
                      <span className="kn-fact-kind"><i aria-hidden="true" />{note.category} · {note.title}{note.review?.pendingRevision !== undefined && ' · Awaiting acceptance'}</span>
                    </button>
                    {noteChip(note)}
                  </li>
                ))}
                {notes.length === 0 && <li className="kn-facts-empty">No notes in this scope yet. The projects around keep their own.</li>}
              </ol>
              {linkedId === undefined && (exported !== undefined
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
                ))}
            </aside>}
          </div>
        )
        : (
          <div className="kn-scroll">
            {lead?.(scopes ?? [], scopeChip)}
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
                      <li className="kn-privacy-row" key={note.id} style={{ '--hue': categoryHue(note.category), animationDelay: `${Math.min(index, 12) * 25}ms` } as CSSProperties}>
                        <button type="button" className="kn-row" onClick={() => read(note)}>
                          <i aria-hidden="true" />
                          <span className="kn-row-text">
                            <span className="kn-row-title">{note.title}</span>
                            {note.excerpt !== '' && <span className="kn-row-excerpt">{note.excerpt}</span>}
                          </span>
                          <span className="kn-row-meta">{note.category} · {note.review?.pendingRevision === undefined ? ago(note.updatedAt) : 'Awaiting acceptance'}</span>
                        </button>
                        {noteChip(note)}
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
