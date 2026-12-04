import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { KnowledgePrivacy, KnowledgePrivacyLabel } from '../../shared/contract'
import { businessOfScope } from '../../shared/knowledge-privacy'
import { field } from './json'
import type { Secrets } from './secrets'

const EDITOR_WARNING = 'Private note files are encrypted. You can edit them only in PerkOS Runtime.'
const SAME_DISK_WARNING = 'This server keeps the key that protects its scope keys on the same disk as the knowledge files.'
const NO_KEYCHAIN = 'This computer has no system keychain, so a knowledge scope cannot be made Private here.'
export class KnowledgeKeychainUnavailable extends Error {
  constructor() { super(NO_KEYCHAIN) }
}
export const PRIVATE_EXIT_WARNING = 'Turning off Private writes this scope’s note files to disk as plain text.'
const pendingChanges = new WeakMap<Context, Set<string>>()

interface PrivateScopeConfirmation {
  surface: 'window' | 'serve'
  confirm(warning: string): boolean | Promise<boolean>
}

/** Save the migration direction next to the key before rewriting any note. */
export type ScopeKey = { key: Buffer } & (
  { files: 'plaintext' | 'protected' } |
  { files: 'encrypting'; implicit?: true } |
  { files: 'decrypting'; target?: Exclude<KnowledgePrivacyLabel, 'private'> }
)
export const knowledgeScopeKeyRef = (scopeId: string): string => `knowledge/scope-key/v1/${scopeId}`

async function readKey(secrets: Secrets, ref: string): Promise<ScopeKey> {
  const value = await secrets.get(ref)
  let record: unknown
  try { record = value === undefined ? undefined : JSON.parse(value) } catch { /* Keep an unreadable key. */ }
  const encoded = field(record, 'key')
  const files = field(record, 'files')
  const target = field(record, 'target')
  if (typeof encoded === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(encoded)) {
    const key = Buffer.from(encoded, 'base64')
    if (key.toString('base64') === encoded) {
      if (files === 'plaintext' || files === 'protected') return { key, files }
      if (files === 'encrypting') return { key, files, ...(field(record, 'implicit') === true ? { implicit: true } : {}) }
      if (files === 'decrypting' && (target === undefined || target === 'open' || target === 'trusted')) return { key, files, target }
    }
  }
  throw new Error('The data key for this knowledge scope could not be opened. Its saved key was kept.')
}

async function saveKey(ctx: Context, secrets: Secrets, scopeId: string, record: ScopeKey): Promise<void> {
  await secrets.set(knowledgeScopeKeyRef(scopeId), JSON.stringify({ ...record, key: record.key.toString('base64') }))
  ctx.knowledge.setScopeKey(scopeId, record)
}

const apply = (ctx: Context, scopeId: string, label: KnowledgePrivacyLabel) =>
  ctx.knowledge.setPrivacy({ kind: 'scope', id: scopeId }, label)

function childScopes(ctx: Context, scopeId: string): string[] {
  const orgId = businessOfScope(scopeId)
  return orgId === undefined ? [] : ctx.projects.list().filter(project => project.orgId === orgId)
    .map(project => `project:${project.id}`)
}

/** Protect local files before sync, or when inheriting protection from a local business. */
export async function protectKnowledgeScope(ctx: Context, scopeId: string, allowSameDisk = false): Promise<void> {
  await scopeChange(ctx, scopeId, async () => {
    const secrets = ctx.get('secrets')
    if (!secrets || (!allowSameDisk && (secrets.storesKeyOnSameDisk() || !(await secrets.available())))) {
      throw new KnowledgeKeychainUnavailable()
    }
    const ref = knowledgeScopeKeyRef(scopeId)
    const record = secrets.has(ref) ? await readKey(secrets, ref) : undefined
    if (record === undefined && ctx.knowledge.hasScopeRecoveryVerifier(scopeId)) throw new Error('Recover the saved Private scope key first.')
    if (record?.files === 'protected') {
      ctx.knowledge.setScopeKey(scopeId, record)
      return
    }
    if (record?.files === 'decrypting') throw new Error('The knowledge scope is still turning off Private.')
    if (allowSameDisk && !(await secrets.available())) throw new KnowledgeKeychainUnavailable()
    const next = record?.files === 'encrypting' ? record
      : { key: record?.key ?? randomBytes(32), files: 'encrypting', implicit: true } as const
    await saveKey(ctx, secrets, scopeId, next)
    await finishMigration(ctx, secrets, scopeId, next)
  })
}

async function finishMigration(ctx: Context, secrets: Secrets, scopeId: string, record: ScopeKey, created = false): Promise<KnowledgePrivacy> {
  if (record.files === 'decrypting') {
    ctx.knowledge.assertScopeCanLeavePrivate(scopeId)
    ctx.knowledge.migrateScopeNotes(scopeId, false)
    const saved = record.target === undefined ? ctx.knowledge.privacy() : apply(ctx, scopeId, record.target)
    for (const child of childScopes(ctx, scopeId)) {
      if (saved.scopes[child] === 'private' || !secrets.has(knowledgeScopeKeyRef(child))) continue
      await scopeChange(ctx, child, async () => {
        if (ctx.knowledge.privacy().scopes[child] === 'private') return
        ctx.knowledge.assertScopeCanLeavePrivate(child)
        const next = { key: (await readKey(secrets, knowledgeScopeKeyRef(child))).key, files: 'decrypting' } as const
        await saveKey(ctx, secrets, child, next)
        await finishMigration(ctx, secrets, child, next)
      })
    }
    // Keep the key until every file and the privacy label have been committed.
    ctx.knowledge.forgetScopeRecoveryKey(scopeId)
    secrets.delete(knowledgeScopeKeyRef(scopeId))
    ctx.knowledge.setScopeKey(scopeId, undefined)
    return saved
  }
  const protectedChildren = new Set<string>()
  for (let children = childScopes(ctx, scopeId); children.length > 0;
    children = childScopes(ctx, scopeId).filter(child => !protectedChildren.has(child))) {
    for (const child of children) {
      await protectKnowledgeScope(ctx, child, true)
      protectedChildren.add(child)
    }
  }
  let saved = ctx.knowledge.privacy()
  try {
    if (record.files === 'encrypting' && !record.implicit && (saved.unreadable || saved.scopes[scopeId] !== 'private')) {
      saved = apply(ctx, scopeId, 'private')
    }
  } catch (error) {
    // No files have been rewritten by this migration yet.
    const current = ctx.knowledge.privacy()
    if (created && !current.unreadable && current.scopes[scopeId] !== 'private') {
      secrets.delete(knowledgeScopeKeyRef(scopeId))
      ctx.knowledge.setScopeKey(scopeId, undefined)
    }
    throw error
  }
  ctx.knowledge.migrateScopeNotes(scopeId, true)
  await saveKey(ctx, secrets, scopeId, { key: record.key, files: 'protected' })
  return saved
}

export async function restoreKnowledgeScopeKeys(ctx: Context, scopeIds: Iterable<string>): Promise<void> {
  const secrets = ctx.get('secrets')
  if (secrets === undefined) return
  for (const scopeId of scopeIds) {
    const ref = knowledgeScopeKeyRef(scopeId)
    if (!secrets.has(ref)) continue
    try {
      let record = await readKey(secrets, ref)
      if (record.files === 'plaintext' && ctx.knowledge.privacy().scopes[scopeId] === 'private') {
        record = { key: record.key, files: 'encrypting' }
        await saveKey(ctx, secrets, scopeId, record)
      }
      ctx.knowledge.setScopeKey(scopeId, record)
      if (record.files === 'encrypting' || record.files === 'decrypting') await finishMigration(ctx, secrets, scopeId, record)
    } catch (error) {
      ctx.get('log')?.error('io.step', 'Restoring Private knowledge', error, { expected: true })
    }
  }
}

/** Read only the key of a fully protected scope. The caller seals it before it leaves the core. */
export async function readScopeRecoveryKey(ctx: Context, scopeId: string): Promise<Buffer> {
  return scopeChange(ctx, scopeId, async () => {
    ctx.knowledge.assertPrivateRecoveryScope(scopeId)
    const record = await readKey(ctx.secrets, knowledgeScopeKeyRef(scopeId))
    try {
      if (record.files !== 'protected') throw new Error('Finish protecting this Private scope before saving a recovery copy.')
      ctx.knowledge.rememberScopeRecoveryKey(scopeId, record.key)
      return Buffer.from(record.key)
    } finally {
      record.key.fill(0)
    }
  })
}

/** Restore the original key without migrating or rewriting the encrypted notes. */
export async function restoreScopeRecoveryKey(ctx: Context, scopeId: string, key: Buffer): Promise<void> {
  await scopeChange(ctx, scopeId, async () => {
    if (key.length !== 32 || !(await ctx.knowledge.needsScopeRecovery(scopeId))) {
      throw new Error('This Private scope does not need a replacement key.')
    }
    ctx.knowledge.checkScopeRecoveryKey(scopeId, key)
    await saveKey(ctx, ctx.secrets, scopeId, { key: Buffer.from(key), files: 'protected' })
    ctx.emit('knowledge/changed', scopeId)
  })
}

/** Applies a local person's decision to protect a scope or restore its plain files. */
export function setKnowledgeScopePrivacy(ctx: Context, scopeId: string, label: KnowledgePrivacyLabel, approval?: PrivateScopeConfirmation): KnowledgePrivacy | Promise<KnowledgePrivacy> {
  ctx.knowledge.assertPrivacyScope(scopeId)
  const privacy = ctx.knowledge.privacy()
  if (privacy.unreadable) throw new Error('The knowledge privacy settings are invalid.')
  const secrets = ctx.get('secrets')
  const ref = knowledgeScopeKeyRef(scopeId)
  if (pendingChanges.get(ctx.root ?? ctx)?.has(scopeId)) throw new Error('A privacy change for this scope is already in progress.')
  if (label !== 'private' && privacy.scopes[scopeId] !== 'private' && !secrets?.has(ref)) return apply(ctx, scopeId, label)
  return scopeChange(ctx, scopeId, () => changeScopePrivacy(ctx, secrets, scopeId, label, approval))
}

async function scopeChange<T>(ctx: Context, scopeId: string, change: () => Promise<T>): Promise<T> {
  const runtime = ctx.root ?? ctx
  let pending = pendingChanges.get(runtime)
  if (!pending) pendingChanges.set(runtime, pending = new Set())
  if (pending.has(scopeId)) throw new Error('A privacy change for this scope is already in progress.')
  pending.add(scopeId)
  try { return await change() } finally { pending.delete(scopeId) }
}

async function changeScopePrivacy(ctx: Context, secrets: Secrets | undefined, scopeId: string, label: KnowledgePrivacyLabel,
  approval?: PrivateScopeConfirmation): Promise<KnowledgePrivacy> {
  const ref = knowledgeScopeKeyRef(scopeId)
  const record = secrets?.has(ref) ? await readKey(secrets, ref) : undefined
  if (record === undefined && ctx.knowledge.hasScopeRecoveryVerifier(scopeId)) throw new Error('Recover the saved Private scope key first.')
  if (label === 'private') {
    if (record?.files === 'protected') {
      ctx.knowledge.setScopeKey(scopeId, record)
      for (const child of childScopes(ctx, scopeId)) await protectKnowledgeScope(ctx, child, true)
      return apply(ctx, scopeId, label)
    }
    const sameDisk = secrets?.storesKeyOnSameDisk() ?? false
    if (!secrets || !(await secrets.available()) || (sameDisk && approval?.surface !== 'serve')) throw new Error(NO_KEYCHAIN)
    if (!approval) throw new Error('Make this knowledge scope Private in the PerkOS Runtime window.')
    if (!(await approval.confirm(sameDisk ? `${EDITOR_WARNING} ${SAME_DISK_WARNING}` : EDITOR_WARNING))) return ctx.knowledge.privacy()
    const next = { key: record?.key ?? randomBytes(32), files: 'encrypting' } as const
    await saveKey(ctx, secrets, scopeId, next)
    return finishMigration(ctx, secrets, scopeId, next, record === undefined)
  }

  if (ctx.knowledge.inheritsFileProtection(scopeId)) return apply(ctx, scopeId, label)
  ctx.knowledge.assertScopeCanLeavePrivate(scopeId)
  if (!approval) throw new Error('Confirm turning off Private in the PerkOS Runtime window or local console. Any saved key was kept.')
  if (!(await approval.confirm(PRIVATE_EXIT_WARNING))) return ctx.knowledge.privacy()
  if (!secrets || !record) return apply(ctx, scopeId, label)
  ctx.knowledge.assertScopeCanLeavePrivate(scopeId)
  const next = { key: record.key, files: 'decrypting', target: label } as const
  await saveKey(ctx, secrets, scopeId, next)
  return finishMigration(ctx, secrets, scopeId, next)
}
