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
import type { KnowledgePrivacy, KnowledgePrivacyLabel, KnowledgePrivacyTarget, RouteClass } from '../../shared/contract'
import { isPrivacyLabel, noteLabel, type PrivacyNote } from '../../shared/knowledge-privacy'
import { isTrustedRoute } from '../../shared/model-choice'
import { field } from './json'
import { trustedRoutes } from './runtimes'
import { writeJson } from './store'

export const KNOWLEDGE_PRIVACY_FILE = 'knowledge-privacy.json'

type Labels = Record<string, KnowledgePrivacyLabel>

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
 * @param orgOf - the business of a project scope, for any other scope undefined.
 * @returns whether a note may go to that route: `noteLabel` decides its label.
 */
export function privacyFilter(dataDir: string, routeClass: RouteClass | undefined, orgOf: (scopeId: string) => string | undefined): (note: PrivacyNote) => boolean {
  const privacy = readKnowledgePrivacy(dataDir)
  // Losing the labels must not send notes the person labelled off this computer: `noteLabel` makes them Private.
  const trusted = privacy.unreadable ? [] : trustedRoutes(dataDir)
  return note => labelAllows(noteLabel(privacy, note, orgOf(note.scopeId)), routeClass, trusted)
}
