/**
 * Knowledge privacy labels live in `knowledge-privacy.json` in this computer's data folder. This computer's
 * own window sets them, and sync can tighten them using the labels sent by a linked computer.
 *
 * Readers ask `privacyFilter` once per request and test each note with the predicate it returns: the labels and
 * the trusted routes are read from disk once, not per note.
 */
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_KNOWLEDGE_PRIVACY, labelAllows, type KnowledgePrivacy, type KnowledgePrivacyLabel, type KnowledgePrivacyTarget, type RouteClass, type RuntimeStatus } from '../../shared/contract'
import { businessScope, isPrivacyLabel, noteLabel, strictestLabel, type PrivacyNote } from '../../shared/knowledge-privacy'
import { modelRouteClass } from '../../shared/model-choice'
import { field } from './json'
import { trustedRoutes } from './runtimes'
import { writeJson } from './store'

export const KNOWLEDGE_PRIVACY_FILE = 'knowledge-privacy.json'
export const PRIVATE_SCOPE_SYNC_VERSION = 2
export const PRIVATE_SCOPE_KEY_SYNC = 'scope-key-v1'
export const PRIVATE_SYNC_REQUIRES_TLS = 'Private knowledge sync requires an encrypted computer link.'
export const PRIVATE_SYNC_REQUIRES_KEYS = 'Both computers need a Runtime version that confirms a local key before Private sync.'

const ROUTE_DESCRIPTIONS: Record<RouteClass, string> = {
  local: 'a local route',
  'own-vendor': 'its own subscription',
  'paid-api': 'a paid API',
  free: 'a free provider',
}

type Labels = Record<string, KnowledgePrivacyLabel>
type PrivacyPredicate = ((note: PrivacyNote) => boolean) & {
  readonly labelFor: (note: PrivacyNote) => KnowledgePrivacyLabel
}
type PrivacyFilter = PrivacyPredicate & {
  readonly sessionKey?: string
  readonly isRestricted?: (note: PrivacyNote) => boolean
}

export type PrivateSyncAccess =
  | { mode: 'open' | 'blocked' }
  | { mode: 'chosen' | 'copy'; offer: number }

function privateOffer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function privateSyncAccess(value: unknown): PrivateSyncAccess | undefined {
  const mode = field(value, 'mode')
  const offer = field(value, 'offer')
  if (mode === 'open' || mode === 'blocked') return { mode }
  if ((mode === 'chosen' || mode === 'copy') && privateOffer(offer)) return { mode, offer }
  return undefined
}

export function privateSyncUsesKey(access: PrivateSyncAccess | undefined): boolean {
  return access?.mode === 'chosen' || access?.mode === 'copy'
}

export function canSyncScope(here: PrivateSyncAccess, there: PrivateSyncAccess): boolean {
  if (here.mode === 'copy') return there.mode === 'chosen' && here.offer === there.offer
  if (there.mode === 'copy') return here.mode === 'chosen' && there.offer === here.offer
  return here.mode === 'open' && there.mode === 'open'
}

export function samePrivateAccess(a: PrivateSyncAccess, b: PrivateSyncAccess): boolean {
  return a.mode === b.mode && field(a, 'offer') === field(b, 'offer')
}

const PRIVATE_SYNC_FAILURE = {
  keychain: 'has no system keychain for Private sync.',
  key: 'could not protect the Private scope with its data key.',
} as const
export type PrivateSyncFailure = keyof typeof PRIVATE_SYNC_FAILURE

export function readPrivateSyncFailure(value: unknown): PrivateSyncFailure | undefined {
  return value === 'keychain' || value === 'key' ? value : undefined
}

export function privateSyncFailureMessage(failure: PrivateSyncFailure, computer = 'This computer'): string {
  return `${computer} ${PRIVATE_SYNC_FAILURE[failure]}`
}

export interface KnowledgePrivateSyncView {
  label: KnowledgePrivacyLabel
  computers: Array<{ id: string; name: string; chosen: boolean }>
  revoked: Array<{ id: string; name: string; pending: boolean; queued: boolean }>
  removed: Array<{ id: string; name: string }>
  failures: Array<{ id: string; message: string }>
}

type Computer = { name: string }
export type PrivateRemoval = { scopeId: string; offer: number; generation: string }
type Removal = Omit<PrivateRemoval, 'scopeId'>
type Selection = Computer & { offer: number }
type Revocation = Computer & Removal & { pending: boolean; claimed: boolean }
type Copy = Selection & { files: Array<{ id: string; identity: string }> }
export type PrivateScopeSync = {
  chosen: Record<string, Selection>
  revoked: Record<string, Revocation>
  copies: Record<string, Copy>
  removed: Record<string, Computer & Removal>
  incoming: Record<string, Computer & Removal>
}

export function isPrivateProject(scopeId: string): boolean {
  return /^project:[\w-]+$/.test(scopeId)
}

export function privateRemoval(value: unknown): PrivateRemoval | undefined {
  const scopeId = field(value, 'scopeId')
  const offer = field(value, 'offer')
  const generation = field(value, 'generation')
  if (typeof scopeId !== 'string' || !isPrivateProject(scopeId) || !privateOffer(offer)
    || typeof generation !== 'string' || !/^[a-f0-9-]{36}$/.test(generation)) return undefined
  return { scopeId, offer, generation }
}

export function samePrivateRemoval(saved: Removal | undefined, request: Removal): boolean {
  return saved?.offer === request.offer && saved.generation === request.generation
}

function namedRecords(value: unknown, valid: (item: unknown) => boolean): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every(item =>
    typeof field(item, 'name') === 'string' && valid(item))
}

function privateScopeFile(dir: string, scopeId: string): string {
  return join(dir, 'private-scopes', `${encodeURIComponent(scopeId)}.json`)
}

export function readPrivateScopeSync(dir: string, scopeId: string): PrivateScopeSync {
  const empty: PrivateScopeSync = { chosen: {}, revoked: {}, copies: {}, removed: {}, incoming: {} }
  if (!isPrivateProject(scopeId)) return empty
  let saved: unknown
  try {
    saved = JSON.parse(readFileSync(privateScopeFile(dir, scopeId), 'utf8'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return empty
    throw new Error('The Private scope sync settings are invalid.')
  }
  const selection = (item: unknown) => privateOffer(field(item, 'offer'))
  const removal = (item: unknown) => privateRemoval({ scopeId, offer: field(item, 'offer'), generation: field(item, 'generation') }) !== undefined
  if (!namedRecords(field(saved, 'chosen'), selection) || !namedRecords(field(saved, 'removed'), removal) || !namedRecords(field(saved, 'incoming'), removal)
    || !namedRecords(field(saved, 'revoked'), item => removal(item) && typeof field(item, 'pending') === 'boolean' && typeof field(item, 'claimed') === 'boolean')
    || !namedRecords(field(saved, 'copies'), item => {
      const files = field(item, 'files')
      return selection(item) && Array.isArray(files) && files.every(file =>
        typeof field(file, 'id') === 'string' && typeof field(file, 'identity') === 'string')
    })) throw new Error('The Private scope sync settings are invalid.')
  return saved as PrivateScopeSync
}

export function savePrivateScopeSync(dir: string, scopeId: string, state: PrivateScopeSync): void {
  if (!isPrivateProject(scopeId)) throw new Error('Only projects can share Private copies.')
  writeJson(privateScopeFile(dir, scopeId), state)
}

export function pendingPrivateRemovals(dir: string, peer: string): PrivateRemoval[] {
  let files
  try {
    files = readdirSync(join(dir, 'private-scopes'), { withFileTypes: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
    throw error
  }
  return files.flatMap(file => {
    if (!file.isFile() || !file.name.endsWith('.json')) return []
    const scopeId = decodeURIComponent(file.name.slice(0, -5))
    const { revoked } = readPrivateScopeSync(dir, scopeId)
    const work = Object.hasOwn(revoked, peer) ? revoked[peer] : undefined
    return work?.pending ? [{ scopeId, offer: work.offer, generation: work.generation }] : []
  })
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

/** An explicit scope label, including the project restriction inherited from its business. */
export function syncScopeLabel(privacy: KnowledgePrivacy, scopeId: string, orgId?: string): KnowledgePrivacyLabel | undefined {
  const own = explicitLabel(privacy.scopes, scopeId)
  const inherited = orgId === undefined ? undefined : explicitLabel(privacy.scopes, businessScope(orgId))
  return own === undefined && inherited === undefined ? undefined : strictestLabel([own, inherited])
}

export function explicitLabel(labels: Labels, id: string): KnowledgePrivacyLabel | undefined {
  return Object.hasOwn(labels, id) ? labels[id] : undefined
}

/** Private Global notes stay local. Private project notes require a peer that understands labels. */
export function holdsBackSync(scopeId: string, withLabels: boolean, ...labels: (KnowledgePrivacyLabel | undefined)[]): boolean {
  return (scopeId === 'global' || !withLabels) && strictestLabel(labels) === 'private'
}

/** Install received labels in one write, before new Markdown can become visible to readers. */
export function mergeKnowledgePrivacy(dataDir: string, scopeId: string, scopeLabel: KnowledgePrivacyLabel | undefined,
  notes: ReadonlyArray<readonly [string, KnowledgePrivacyLabel]>, orgId?: string): { updated?: KnowledgePrivacy; refused: number } {
  if (scopeLabel === undefined && notes.length === 0) return { refused: 0 }
  const saved = load(dataDir)
  let refused = 0
  const accepts = (current: KnowledgePrivacyLabel | undefined, incoming: KnowledgePrivacyLabel): boolean => {
    if (strictestLabel([current, incoming]) === incoming) return true
    refused += 1
    return false
  }
  const updateScope = scopeLabel !== undefined && accepts(syncScopeLabel(saved, scopeId, orgId), scopeLabel)
    && scopeLabel !== explicitLabel(saved.scopes, scopeId)
  const updateNotes = new Map<string, KnowledgePrivacyLabel>()
  for (const [id, incoming] of notes) {
    const current = updateNotes.get(id) ?? explicitLabel(saved.notes, id)
    if (accepts(current, incoming) && current !== incoming) updateNotes.set(id, incoming)
  }
  if (!updateScope && updateNotes.size === 0) return { refused }
  const updated = {
    scopes: updateScope ? { ...saved.scopes, [scopeId]: scopeLabel } : saved.scopes,
    notes: { ...saved.notes, ...Object.fromEntries(updateNotes) },
  }
  writeJson(join(dataDir, KNOWLEDGE_PRIVACY_FILE), updated)
  return { updated, refused }
}

/** The route selected for a knowledge prompt, including a runtime fallback. */
export function knowledgeRouteClass(status: RuntimeStatus | undefined, model: string): RouteClass | undefined {
  if (status === undefined) return undefined
  // The local Ollama server can forward requests for cloud models.
  if (status.id === 'ollama' && /(?:[:-]cloud)$/i.test(model)) return undefined
  // A runtime may choose a new default provider after reporting its status.
  if (status.providerRouteClasses !== undefined && (status.modelRouteClasses === undefined || model === '')) {
    const slash = model.indexOf('/')
    if (slash < 0 || !Object.hasOwn(status.providerRouteClasses, model.slice(0, slash))) return undefined
  }
  return modelRouteClass(status, model)
}

/**
 * Read the labels and the trusted routes once.
 * @param dataDir - this computer's data folder.
 * @param routeClass - where the notes would go; an unknown route is trusted with nothing but Open notes.
 * @param orgOf - the business of a project scope, for any other scope undefined.
 * @param folder - the project or chat folder for this turn, when assigned.
 * @returns whether a note may go to that route, with a session key when privacy restricts conversation reuse.
 */
export function privacyFilter(dataDir: string, routeClass: RouteClass | undefined, orgOf: (scopeId: string) => string | undefined, folder?: string): PrivacyFilter {
  const { privacy, allows, canRead, labelFor } = privacyAccess(dataDir, routeClass, folder, orgOf)
  const hasRestrictions = privacy.unreadable || [privacy.scopes, privacy.notes].some(labels => Object.values(labels).some(label => label !== 'open'))
  if (!hasRestrictions) return canRead
  const permissions = [allows('private'), allows('trusted')]
  const sessionKey = createHash('sha256').update(JSON.stringify([privacy, permissions])).digest('hex')
  return Object.assign(canRead, { sessionKey, isRestricted: (note: PrivacyNote) => labelFor(note) !== 'open' })
}

/** Count distinct notes rejected by the turn's readers, using the same labels that enforced the policy. */
export function privacyOmissions(route: RouteClass | undefined, folder?: string) {
  const omitted = new Map<string, KnowledgePrivacyLabel>()
  return {
    track(canRead?: PrivacyPredicate): ((note: PrivacyNote) => boolean) | undefined {
      if (canRead === undefined) return undefined
      return note => {
        if (canRead(note)) return true
        omitted.set(JSON.stringify([note.scopeId, note.id]), canRead.labelFor(note))
        return false
      }
    },
    notice(): string | undefined {
      if (omitted.size === 0) return undefined
      const counts = { trusted: 0, private: 0, open: 0 }
      for (const label of omitted.values()) counts[label]++
      const notes = (['trusted', 'private'] as const).filter(label => counts[label] > 0).map(label => {
        const name = label === 'trusted' ? 'Trusted' : 'Private'
        return `${counts[label]} ${name} ${counts[label] === 1 ? 'note' : 'notes'}`
      }).join(' and ')
      const destination = route === 'local' && folder !== undefined && counts.private > 0
        ? counts.trusted > 0 ? 'a project folder and an untrusted local route' : 'a project folder'
        : route === undefined ? 'an unknown route' : ROUTE_DESCRIPTIONS[route]
      return `${notes} ${omitted.size === 1 ? 'was' : 'were'} left out: this turn uses ${destination}.`
    },
  }
}

function privacyAccess(dataDir: string, routeClass: RouteClass | undefined, folder?: string, orgOf?: (scopeId: string) => string | undefined) {
  const privacy = readKnowledgePrivacy(dataDir)
  // Losing the labels must not send notes the person labelled off this computer: `noteLabel` makes them Private.
  const trusted = privacy.unreadable ? [] : trustedRoutes(dataDir)
  // Until agents have a sandbox, Private knowledge stays in folderless local turns.
  const allows = (label: KnowledgePrivacyLabel): boolean =>
    labelAllows(label, routeClass, trusted) && (label !== 'private' || folder === undefined)
  const labelFor = (note: PrivacyNote): KnowledgePrivacyLabel => noteLabel(privacy, note, orgOf?.(note.scopeId))
  const canRead = Object.assign((note: PrivacyNote) => allows(labelFor(note)), { labelFor })
  return { privacy, allows, canRead, labelFor }
}

/** A single policy snapshot for the automatic Global brief and any reply or session derived from it. */
export function globalChatPrivacy(dataDir: string, routeClass: RouteClass | undefined, folder?: string): {
  canRead: PrivacyPredicate
  revision: string
} {
  const { privacy, allows, canRead } = privacyAccess(dataDir, routeClass, folder)
  const scopeLabel = privacy.unreadable ? 'private' : privacy.scopes['global'] ?? DEFAULT_KNOWLEDGE_PRIVACY
  const defaultAllowed = allows(scopeLabel)
  const exceptions = defaultAllowed
    ? Object.keys(privacy.notes).filter(id => !canRead({ scopeId: 'global', id })).sort()
    : []
  // Use policy metadata only. Include labels of moved or missing notes so earlier material stays covered.
  const revision = createHash('sha256').update(JSON.stringify([1, defaultAllowed, exceptions])).digest('hex')
  return { canRead, revision }
}

/** The policy for the notes and any model replies a project conversation can reuse. */
export function projectChatPrivacy(dataDir: string, routeClass: RouteClass | undefined, scopes: readonly string[], orgOf: (scopeId: string) => string | undefined, folder?: string): {
  canRead?: PrivacyPredicate
  revision?: string
} {
  const { privacy, canRead } = privacyAccess(dataDir, routeClass, folder, orgOf)
  const labelledNotes = Object.keys(privacy.notes).sort()
  const blocked = scopes.slice().sort().flatMap(scopeId => {
    if (!canRead({ scopeId, id: '' })) return [[scopeId]]
    const notes = labelledNotes.filter(id => !canRead({ scopeId, id }))
    return notes.length === 0 ? [] : [[scopeId, ...notes]]
  })
  return blocked.length === 0 ? {} : { canRead, revision: createHash('sha256').update(JSON.stringify(blocked)).digest('hex') }
}
