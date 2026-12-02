import { randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { KnowledgePrivacy, KnowledgePrivacyLabel } from '../../shared/contract'
import { field } from './json'
import type { Secrets } from './secrets'

const EDITOR_WARNING = 'When encryption is enabled for this scope, you can edit its notes only in PerkOS Runtime.'
const SAME_DISK_WARNING = 'This server keeps the key that protects its scope keys on the same disk as the knowledge files.'
const NO_KEYCHAIN = 'This computer has no system keychain, so a knowledge scope cannot be made Private here.'
const pendingChanges = new WeakMap<Context, Set<string>>()

interface PrivateScopeConfirmation {
  surface: 'window' | 'serve'
  confirm(warning: string): boolean | Promise<boolean>
}

/** The encrypted secret contains the key and the last confirmed state of the note files. */
export const knowledgeScopeKeyRef = (scopeId: string): string => `knowledge/scope-key/v1/${scopeId}`

function keyRecord(value: string | undefined): { files: 'plaintext' | 'protected' } {
  let record: unknown
  try { record = value === undefined ? undefined : JSON.parse(value) } catch { /* An unreadable key must be retained. */ }
  const key = field(record, 'key')
  const files = field(record, 'files')
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key)
    || Buffer.from(key, 'base64').toString('base64') !== key || (files !== 'plaintext' && files !== 'protected')) {
    throw new Error('The data key for this knowledge scope could not be opened. Its saved key was kept.')
  }
  return { files }
}

/** Applies a local person's decision. Label sync and note labels do not create or retire scope keys. */
export function setKnowledgeScopePrivacy(ctx: Context, scopeId: string, label: KnowledgePrivacyLabel, approval?: PrivateScopeConfirmation): KnowledgePrivacy | Promise<KnowledgePrivacy> {
  ctx.knowledge.assertPrivacyScope(scopeId)
  const apply = () => ctx.knowledge.setPrivacy({ kind: 'scope', id: scopeId }, label)
  const secrets = ctx.get('secrets')
  if (!secrets) {
    if (label === 'private') throw new Error(NO_KEYCHAIN)
    return apply()
  }
  const runtime = ctx.root ?? ctx
  let pending = pendingChanges.get(runtime)
  if (!pending) pendingChanges.set(runtime, pending = new Set())
  if (pending.has(scopeId)) throw new Error('A privacy change for this scope is already in progress.')
  const ref = knowledgeScopeKeyRef(scopeId)
  if (label !== 'private' && !secrets.has(ref)) return apply()

  pending.add(scopeId)
  return changeScopePrivacy(ctx, secrets, scopeId, ref, label, apply, approval).finally(() => pending.delete(scopeId))
}

async function changeScopePrivacy(ctx: Context, secrets: Secrets, scopeId: string, ref: string, label: KnowledgePrivacyLabel,
  apply: () => KnowledgePrivacy, approval?: PrivateScopeConfirmation): Promise<KnowledgePrivacy> {
  if (label !== 'private') {
    if (keyRecord(await secrets.get(ref)).files !== 'plaintext') {
      throw new Error('Restore the scope’s notes to plaintext before turning Private off. Its data key was kept.')
    }
    const saved = apply()
    secrets.delete(ref)
    return saved
  }

  if (ctx.knowledge.privacy().unreadable) throw new Error('The knowledge privacy settings are invalid.')
  const sameDisk = secrets.storesKeyOnSameDisk()
  if (!(await secrets.available()) || (sameDisk && approval?.surface !== 'serve')) throw new Error(NO_KEYCHAIN)
  if (!approval) throw new Error('Make this knowledge scope Private in the PerkOS Runtime window.')
  if (!(await approval.confirm(sameDisk ? `${EDITOR_WARNING} ${SAME_DISK_WARNING}` : EDITOR_WARNING))) return ctx.knowledge.privacy()

  if (secrets.has(ref)) {
    keyRecord(await secrets.get(ref))
    return apply()
  }
  // This release prepares keys while files are still plain. Encryption must record protected files before writing any ciphertext.
  await secrets.set(ref, JSON.stringify({ key: randomBytes(32).toString('base64'), files: 'plaintext' }))
  try {
    return apply()
  } catch (error) {
    const privacy = ctx.knowledge.privacy()
    if (!privacy.unreadable && privacy.scopes[scopeId] !== 'private') {
      try { secrets.delete(ref) } catch { /* A retained plaintext key can be reused or retired on retry. */ }
    }
    throw error
  }
}
