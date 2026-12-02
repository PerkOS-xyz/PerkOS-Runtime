/**
 * Knowledge sync between two nodes, as pure decisions. The node that holds the
 * link keeps, per peer and per scope, how every note stood after their last
 * sync (the base). Comparing its own notes, the peer's and that base says, for
 * each note, which side changed: only one side changed, that side wins; both
 * changed, the two are merged line by line from the base, and when they edited
 * the same lines the peer's version is kept beside as a conflict copy, so no
 * text is ever lost. An edit beats a delete. A note is known by its
 * `perkos-id`, so a rename travels as a move.
 */
import { diff3Merge } from 'node-diff3'
import type { KnowledgePrivacyLabel } from '../../../shared/contract'
import { isPrivacyLabel } from '../../../shared/knowledge-privacy'
import { formatNote, parseNote } from './note'

/** Advertised by the hello response and sent back on requests that use the labelled protocol. */
export const KNOWLEDGE_LABELS_VERSION = 1

export function readSyncLabel(value: unknown): KnowledgePrivacyLabel | undefined {
  if (value === undefined) return undefined
  if (!isPrivacyLabel(value)) throw new Error('Invalid knowledge sync privacy label.')
  return value
}

/** One note as a node sees it: where it is in its scope's folder, and its content's hash; or that it was deleted. */
export interface SyncEntry {
  id: string
  /** Relative to the scope's folder. */
  path: string
  /** SHA-256 of the file's content; empty for a deleted note. */
  hash: string
  deleted?: boolean
  noteLabel?: KnowledgePrivacyLabel
}

export interface SyncChange {
  id: string
  path?: string
  content?: string
  deleted?: boolean
  noteLabel?: KnowledgePrivacyLabel
}

export type SyncContent = Required<Pick<SyncChange, 'id' | 'path' | 'content'>> &
  Pick<SyncChange, 'noteLabel'> & { scopeLabel?: KnowledgePrivacyLabel }

/** What to do with one note. */
export type SyncStep =
  | { id: string; kind: 'same' }
  /** The peer's version (content, move or delete) comes here. */
  | { id: string; kind: 'pull' }
  /** This node's version goes to the peer. */
  | { id: string; kind: 'push' }
  /** Both changed the content since the base: merge them. */
  | { id: string; kind: 'merge' }
  /** Gone everywhere: forget it. */
  | { id: string; kind: 'drop' }

const same = (a: SyncEntry | undefined, b: SyncEntry | undefined): boolean =>
  (a === undefined && b === undefined)
  || (a !== undefined && b !== undefined && (a.deleted === true) === (b.deleted === true) && (a.deleted === true || (a.hash === b.hash && a.path === b.path)))

const gone = (entry: SyncEntry | undefined): boolean => entry === undefined || entry.deleted === true

/**
 * Decide, for every note either side or the base knows, what to do.
 * @param local - this node's notes, by id.
 * @param remote - the peer's notes, by id.
 * @param base - how they stood after the last sync with this peer, by id.
 * @returns one step per note.
 */
export function planSync(local: ReadonlyMap<string, SyncEntry>, remote: ReadonlyMap<string, SyncEntry>, base: ReadonlyMap<string, SyncEntry>): SyncStep[] {
  const ids = new Set([...local.keys(), ...remote.keys(), ...base.keys()])
  // A note the base knows that a side no longer lists was deleted on that side.
  const seen = (entry: SyncEntry | undefined, s: SyncEntry | undefined): SyncEntry | undefined => entry ?? (s === undefined ? undefined : { id: s.id, path: s.path, hash: '', deleted: true })
  return [...ids].sort().map((id): SyncStep => {
    const s = base.get(id)
    const a = seen(local.get(id), s)
    const b = seen(remote.get(id), s)
    if (same(a, b)) return gone(a) && gone(b) && (a === undefined || b === undefined) ? { id, kind: 'drop' } : { id, kind: 'same' }
    if (same(a, s)) return { id, kind: 'pull' }
    if (same(b, s)) return { id, kind: 'push' }
    // Both changed since the base. An edit beats a delete.
    if (gone(a)) return { id, kind: 'pull' }
    if (gone(b)) return { id, kind: 'push' }
    // The same content in two places: this node's place stands.
    if (a?.hash === b?.hash) return { id, kind: 'push' }
    return { id, kind: 'merge' }
  })
}

/** The result of merging two versions of a note. */
export type MergeResult = { clean: true; content: string } | { clean: false }

/**
 * Merge two versions of a note from their common base: the frontmatter key by
 * key (the latest `updated` wins), the text line by line.
 * @param mine - this node's version.
 * @param base - the version both started from.
 * @param theirs - the peer's version.
 * @returns the merged note, or that the same lines changed on both sides.
 */
export function mergeNote(mine: string, base: string, theirs: string): MergeResult {
  const a = parseNote(mine)
  const o = parseNote(base)
  const b = parseNote(theirs)
  const fields = new Map<string, string>()
  for (const key of new Set([...a.fields.keys(), ...b.fields.keys()])) {
    const av = a.fields.get(key)
    const ov = o.fields.get(key)
    const bv = b.fields.get(key)
    const value = av === bv ? av : av === ov ? bv : bv === ov ? av : key === 'updated' ? [av ?? '', bv ?? ''].sort().at(-1) : av
    if (value !== undefined) fields.set(key, value)
  }
  const regions = diff3Merge(a.body.split('\n'), o.body.split('\n'), b.body.split('\n'))
  if (regions.some(region => 'conflict' in region)) return { clean: false }
  const body = regions.flatMap(region => ('ok' in region ? region.ok ?? [] : [])).join('\n')
  return { clean: true, content: formatNote({ fields, body }) }
}

/**
 * Where the peer's version of a note goes when it conflicts: beside it, named for the peer and the time.
 * @param path - the note's path in its scope's folder.
 * @param peer - the peer's name.
 * @param at - when the conflict was found.
 * @returns the conflict copy's path.
 */
export function conflictPath(path: string, peer: string, at: Date): string {
  const stamp = at.toISOString().slice(0, 16).replace('T', ' ').replace(':', '')
  const safePeer = peer.replace(/[\\/:*?"<>|]/g, ' ').trim().slice(0, 40) || 'another computer'
  return path.replace(/(\.md)?$/i, ` (conflicted copy ${safePeer} ${stamp}).md`)
}

/**
 * @param content - a note's file.
 * @param id - the id the copy gets.
 * @returns the same note under another id, so the copy and the original are two notes.
 */
export function withId(content: string, id: string): string {
  const note = parseNote(content)
  note.fields.set('perkos-id', id)
  return formatNote(note)
}
