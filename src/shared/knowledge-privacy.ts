/**
 * How knowledge privacy labels combine, for the main process and the screens alike: a note's own label, its scope's
 * label and, for a project's note, its business's label. The strictest wins.
 */
import { DEFAULT_KNOWLEDGE_PRIVACY, KNOWLEDGE_PRIVACY_LABELS, type KnowledgeNoteView, type KnowledgePrivacy, type KnowledgePrivacyLabel } from './contract'

const BUSINESS_SCOPE_PREFIX = 'business:'

/** What deciding a note's label needs of the note. */
export type PrivacyNote = Pick<KnowledgeNoteView, 'id' | 'scopeId'>

export function isPrivacyLabel(value: unknown): value is KnowledgePrivacyLabel {
  return typeof value === 'string' && (KNOWLEDGE_PRIVACY_LABELS as readonly string[]).includes(value)
}

/** @returns the scope a business's label is set on; its projects' notes follow it. */
export function businessScope(orgId: string): string {
  return `${BUSINESS_SCOPE_PREFIX}${orgId}`
}

/** @returns the business of a business scope id, or undefined for any other scope. */
export function businessOfScope(scopeId: string): string | undefined {
  return scopeId.startsWith(BUSINESS_SCOPE_PREFIX) ? scopeId.slice(BUSINESS_SCOPE_PREFIX.length) : undefined
}

/** @returns the strictest of the labels given, or the default when none is. */
export function strictestLabel(labels: Iterable<KnowledgePrivacyLabel | undefined>): KnowledgePrivacyLabel {
  let strictest = DEFAULT_KNOWLEDGE_PRIVACY
  for (const label of labels) {
    if (label !== undefined && KNOWLEDGE_PRIVACY_LABELS.indexOf(label) > KNOWLEDGE_PRIVACY_LABELS.indexOf(strictest)) strictest = label
  }
  return strictest
}

function labelIn(labels: Record<string, KnowledgePrivacyLabel>, id: string): KnowledgePrivacyLabel | undefined {
  return Object.hasOwn(labels, id) ? labels[id] : undefined
}

/**
 * @param privacy - this computer's labels.
 * @param note - the note.
 * @param orgId - the business of the note's project, for a project's note.
 * @returns the label that decides where the note may go. Labels that could not be read make it Private.
 */
export function noteLabel(privacy: KnowledgePrivacy, note: PrivacyNote, orgId?: string): KnowledgePrivacyLabel {
  if (privacy.unreadable) return 'private'
  return strictestLabel([
    labelIn(privacy.notes, note.id),
    labelIn(privacy.scopes, note.scopeId),
    orgId === undefined ? undefined : labelIn(privacy.scopes, businessScope(orgId)),
  ])
}
