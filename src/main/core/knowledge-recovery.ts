import { createHash, randomBytes, type KeyObject } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core'
import type { EncryptionPublicJwk } from '../../shared/contract'
import { field } from './json'
import { readScopeRecoveryKey, restoreScopeRecoveryKey } from './knowledge-keys'
import { nodeEncryptionKey, nodeKey } from './node-key'
import type { Secrets } from './secrets'

export const SAVE_RECOVERY_COPY = 'knowledge.recovery.save'
export const READ_RECOVERY_COPY = 'knowledge.recovery.read'

export type RecoveryOperation = 'save' | 'restore'
export interface RecoveryPeer {
  id: string
  name: string
  identity: string
  fingerprint: string
  key: EncryptionPublicJwk
}

interface Envelope {
  enc: string
  ct: string
}

const suite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm(),
})
const info = Buffer.from('PerkOS Private scope recovery v1')
const idPattern = /^[\w-]{1,80}$/
const scopePattern = /^(?:global|(?:business|project):[\w-]{1,80})$/
const noncePattern = /^[A-Za-z0-9_-]{32}$/

export function recoveryCall(method: unknown): method is typeof SAVE_RECOVERY_COPY | typeof READ_RECOVERY_COPY {
  return method === SAVE_RECOVERY_COPY || method === READ_RECOVERY_COPY
}

function recoveryBinding(operation: RecoveryOperation, scope: string, owner: string, holder: string, recipient: EncryptionPublicJwk, nonce = ''): Buffer {
  return Buffer.from(JSON.stringify([operation, scope, owner, holder, recipient.x, nonce]))
}

function decode(value: unknown, size: number): Buffer {
  if (typeof value !== 'string' || value.length !== Math.ceil(size * 4 / 3)) throw new Error('Invalid Private recovery envelope.')
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.length !== size || bytes.toString('base64url') !== value) throw new Error('Invalid Private recovery envelope.')
  return bytes
}

async function seal(key: Buffer, recipient: EncryptionPublicJwk, aad: Buffer): Promise<Envelope> {
  const recipientPublicKey = await suite.kem.importKey('jwk', recipient, true)
  const { enc, ct } = await suite.seal({ recipientPublicKey, info }, key, aad)
  return { enc: Buffer.from(enc).toString('base64url'), ct: Buffer.from(ct).toString('base64url') }
}

async function open(value: unknown, privateKey: KeyObject, aad: Buffer): Promise<Buffer> {
  const enc = decode(field(value, 'enc'), 32)
  const ct = decode(field(value, 'ct'), 48)
  try {
    const recipientKey = await suite.kem.importKey('jwk', privateKey.export({ format: 'jwk' }), false)
    const key = Buffer.from(await suite.open({ recipientKey, enc, info }, ct, aad))
    if (key.length === 32) return key
    key.fill(0)
  } catch {
    // Never put an envelope, key, or underlying crypto error in the link response.
  }
  throw new Error('The Private recovery copy could not be authenticated.')
}

function copyRef(scope: string, owner: string): string {
  return 'knowledge/recovery-copy/v1/' + createHash('sha256').update(JSON.stringify([owner, scope])).digest('hex')
}

function checkScopeId(scope: unknown): asserts scope is string {
  if (typeof scope !== 'string' || !scopePattern.test(scope)) throw new Error('Invalid Private recovery scope.')
}

async function localKeys(secrets: Secrets) {
  if (secrets.storesKeyOnSameDisk() || !(await secrets.available())) throw new Error('Private recovery requires a system keychain.')
  const [key, identity] = await Promise.all([nodeEncryptionKey(secrets, false), nodeKey(secrets, false)])
  if (key === undefined || identity === undefined) throw new Error('Unlock this computer’s keychain and link the computers again if its identity was lost.')
  return { ...key, identity: identity.thumbprint }
}

async function currentLocalKeys(ctx: Context) {
  const local = await localKeys(ctx.secrets)
  if (ctx.nodes.key?.thumbprint !== local.identity || ctx.nodes.encryptionKey?.x !== local.jwk.x) {
    throw new Error('Restart Runtime to use this computer’s new link keys.')
  }
  return local
}

export async function saveRecoveryCopy(ctx: Context, scope: string, computer: string): Promise<void> {
  checkScopeId(scope)
  const peer = ctx.nodes.privateRecoveryPeer(computer)
  const self = ctx.nodes.self().id
  await currentLocalKeys(ctx)
  const key = await readScopeRecoveryKey(ctx, scope)
  try {
    const envelope = await seal(key, peer.key, recoveryBinding('save', scope, self, peer.id, peer.key))
    if (await ctx.nodes.callPrivateRecovery(peer, SAVE_RECOVERY_COPY, [scope, envelope]) !== true) {
      throw new Error('The linked computer did not confirm that it kept the recovery copy.')
    }
  } finally {
    key.fill(0)
  }
}

export async function recoverFromCopy(ctx: Context, scope: string, computer: string): Promise<void> {
  checkScopeId(scope)
  if (!(await ctx.knowledge.needsScopeRecovery(scope))) throw new Error('This Private scope does not need a replacement key.')
  const self = ctx.nodes.self().id
  const peer = ctx.nodes.privateRecoveryPeer(computer)
  const local = await currentLocalKeys(ctx)
  const nonce = randomBytes(24).toString('base64url')
  const envelope = await ctx.nodes.callPrivateRecovery(peer, READ_RECOVERY_COPY, [scope, nonce])
  const key = await open(envelope, local.privateKey, recoveryBinding('restore', scope, self, peer.id, local.jwk, nonce))
  try {
    const current = await currentLocalKeys(ctx)
    if (current.identity !== local.identity || current.jwk.x !== local.jwk.x) throw new Error('The local identity changed during Private recovery.')
    await restoreScopeRecoveryKey(ctx, scope, key)
  } finally {
    key.fill(0)
  }
}

/** Called by the authenticated, pinned TLS transport. The holder's window authorizes each request. */
export async function receiveRecoveryCall(secrets: Secrets, self: string, method: typeof SAVE_RECOVERY_COPY | typeof READ_RECOVERY_COPY,
  [scope, value]: unknown[], checkPeer: () => RecoveryPeer, confirm: (operation: RecoveryOperation, scope: string, peer: RecoveryPeer) => Promise<void>): Promise<true | Envelope> {
  checkScopeId(scope)
  const peer = checkPeer()
  if (!idPattern.test(peer.id) || !idPattern.test(self) || self === peer.id) throw new Error('Invalid Private recovery computer.')
  const current = () => {
    const link = checkPeer()
    if (link.id !== peer.id || link.identity !== peer.identity || link.key.x !== peer.key.x) {
      throw new Error('The Private recovery link changed. Try again from the window.')
    }
  }
  const local = await localKeys(secrets)
  current()
  const ref = copyRef(scope, peer.id)
  const binding = recoveryBinding('save', scope, peer.id, self, local.jwk)
  if (method === SAVE_RECOVERY_COPY) {
    const key = await open(value, local.privateKey, binding)
    key.fill(0)
    await confirm('save', scope, peer)
    current()
    await secrets.set(ref, JSON.stringify({ enc: field(value, 'enc'), ct: field(value, 'ct') }))
    return true
  }
  if (typeof value !== 'string' || !noncePattern.test(value)) throw new Error('Invalid Private recovery request.')
  const saved = await secrets.get(ref)
  if (saved === undefined) throw new Error('This computer has no recovery copy for that Private scope.')
  await confirm('restore', scope, peer)
  current()
  if (await secrets.get(ref) !== saved) throw new Error('The Private recovery copy changed. Try again from the window.')
  let envelope: unknown
  try { envelope = JSON.parse(saved) as unknown } catch { throw new Error('Invalid Private recovery envelope.') }
  const key = await open(envelope, local.privateKey, binding)
  try {
    const result = await seal(key, peer.key, recoveryBinding('restore', scope, peer.id, self, peer.key, value))
    current()
    return result
  } finally {
    key.fill(0)
  }
}
