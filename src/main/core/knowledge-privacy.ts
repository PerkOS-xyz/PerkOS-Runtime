/**
 * Knowledge privacy labels: this computer's own setting, in `knowledge-privacy.json` in its data folder. They are
 * never written into the notes, so a label does not travel with a note to a linked computer, and only this
 * computer's own window sets one (`WINDOW_ONLY`).
 *
 * Readers ask `privacyFilter` once per request and test each note with the predicate it returns: the labels and
 * the trusted routes are read from disk once, not per note.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_KNOWLEDGE_PRIVACY, KNOWLEDGE_PRIVACY_LABELS, type KnowledgeNoteView, type KnowledgePrivacy,
  type KnowledgePrivacyLabel, type KnowledgePrivacyTarget, type RouteClass,
} from '../../shared/contract'
import { isTrustedRoute } from '../../shared/model-choice'
import { field } from './json'
import { trustedRoutes } from './runtimes'
import { writeJson } from './store'

export const KNOWLEDGE_PRIVACY_FILE = 'knowledge-privacy.json'

type Labels = Record<string, KnowledgePrivacyLabel>

/** What a filter needs of a note. */
export type PrivacyNote = Pick<KnowledgeNoteView, 'id' | 'scopeId'>

export function isPrivacyLabel(value: unknown): value is KnowledgePrivacyLabel {
  return typeof value === 'string' && (KNOWLEDGE_PRIVACY_LABELS as readonly string[]).includes(value)
}

function isLabels(value: unknown): value is Labels {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(isPrivacyLabel)
}

/** @throws when the file exists and cannot be read or holds anything but labels. A missing file is no labels. */
function load(dataDir: string): { scopes: Labels; notes: Labels } {
  let saved: unknown
  try {
    saved = JSON.parse(readFileSync(join(dataDir, KNOWLEDGE_PRIVACY_FILE), 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { scopes: {}, notes: {} }
    throw new Error('The knowledge privacy settings are invalid.')
  }
  const scopes = field(saved, 'scopes')
  const notes = field(saved, 'notes')
  if (!isLabels(scopes) || !isLabels(notes)) throw new Error('The knowledge privacy settings are invalid.')
  return { scopes, notes }
}

/** @returns this computer's labels; a damaged file is reported as `unreadable`, never as no labels. */
export function readKnowledgePrivacy(dataDir: string): KnowledgePrivacy {
  try {
    return load(dataDir)
  } catch {
    return { scopes: {}, notes: {}, unreadable: true }
  }
}

/**
 * Save one label. A file that cannot be read is left as it is, so labels the person set are never lost to a write.
 * @returns all labels as saved.
 */
export function saveKnowledgePrivacy(dataDir: string, target: KnowledgePrivacyTarget, label: unknown): KnowledgePrivacy {
  if (!isPrivacyLabel(label)) throw new Error('Choose a valid knowledge privacy label.')
  const saved = load(dataDir)
  const key = target.kind === 'scope' ? 'scopes' : 'notes'
  const next = { ...saved, [key]: { ...saved[key], [target.id]: label } }
  writeJson(join(dataDir, KNOWLEDGE_PRIVACY_FILE), next)
  return next
}

function labelIn(labels: Labels, id: string): KnowledgePrivacyLabel | undefined {
  return Object.hasOwn(labels, id) ? labels[id] : undefined
}

/** @returns the strictest of the labels given, or the default when none is. */
export function strictestLabel(labels: Iterable<KnowledgePrivacyLabel | undefined>): KnowledgePrivacyLabel {
  let strictest = DEFAULT_KNOWLEDGE_PRIVACY
  for (const label of labels) {
    if (label !== undefined && KNOWLEDGE_PRIVACY_LABELS.indexOf(label) > KNOWLEDGE_PRIVACY_LABELS.indexOf(strictest)) strictest = label
  }
  return strictest
}

/** @returns whether a note with this label may go to a model on this route class. */
export function labelAllows(label: KnowledgePrivacyLabel, routeClass: RouteClass | undefined, trusted: readonly RouteClass[]): boolean {
  if (label === 'private') return routeClass === 'local'
  if (label === 'trusted') return isTrustedRoute(routeClass, trusted)
  return true
}

/**
 * Read the labels and the trusted routes once.
 * @param dataDir - this computer's data folder.
 * @param routeClass - where the notes would go; an unknown route is trusted with nothing but Open notes.
 * @param scopesOf - every scope whose label applies to a note of this scope, the scope itself included.
 * @returns whether a note may go to that route: the strictest of its own label and its scopes' decides.
 */
export function privacyFilter(dataDir: string, routeClass: RouteClass | undefined, scopesOf: (scopeId: string) => readonly string[]): (note: PrivacyNote) => boolean {
  const privacy = readKnowledgePrivacy(dataDir)
  // Losing the labels must not send notes the person labelled off this computer.
  if (privacy.unreadable) return () => labelAllows('private', routeClass, [])
  const trusted = trustedRoutes(dataDir)
  return note => labelAllows(strictestLabel([
    labelIn(privacy.notes, note.id),
    ...scopesOf(note.scopeId).map(scopeId => labelIn(privacy.scopes, scopeId)),
  ]), routeClass, trusted)
}
