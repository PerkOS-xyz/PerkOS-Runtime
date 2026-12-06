/**
 * This computer's own key.
 *
 * A session's refresh token is a secret in a file. Whoever copies it can use
 * it from another machine until the owner next renews. A key that never
 * leaves the computer closes that: the computer makes a key pair once, keeps
 * the private half in the system keychain, and signs a small proof with it on
 * every request for tokens. The sign-in service ties the session to that key,
 * so a copied token is of no use to a machine that cannot sign with it.
 *
 * The proof is the standard one for this (DPoP, RFC 9449): a signed JWT that
 * carries the public half of the key and says which request it is for. It is
 * good for that one request, once, for about a minute.
 *
 * The key belongs to the computer, not to a session: it stays when the person
 * signs out, so the service knows the same computer when they sign in again.
 * Startup loads the same key for computer links and account requests, whether
 * or not anyone signs in.
 */
import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto'
import { join } from 'node:path'
import { symbols } from '@deepseek-ai/cordis'
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core'
import type { EncryptionPublicJwk } from '../../shared/contract'
import { nodeFingerprint, publicKeyHash, type PublicJwk } from '../../shared/key'
import { ES256, P256, X25519, X25519_JWK_CURVE, LEGACY_PROOF_MAX_CHARS, isCurveShare } from './crypto-policy'
import { linkCertificate } from './link-certificate'
import type { Log } from './log'
import type { Secrets } from './secrets'
import { readJson } from './store'

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')

/** The public half as a proof carries it: what the key is made of and nothing else. */
export type { PublicJwk } from '../../shared/key'

export const KEY_CHANGED = "This computer's key changed"
export const TICKET_PROOF = 'perkos-ticket+jwt'
export const TICKET_NONCE = 'x-perkos-key-nonce'
export const OPLOG_PROOF = 'perkos-oplog+jwt'
export const LINK_RENEW_PROOF = 'perkos-link-renew+jwt'

/** The key a DPoP proof claims. Verify the proof before trusting it. */
export function proofKey(token: unknown): PublicJwk | undefined {
  if (typeof token !== 'string' || token.length > LEGACY_PROOF_MAX_CHARS) return undefined
  try {
    const header = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8')) as { jwk?: unknown }
    return publicJwk(header.jwk)
  } catch {
    // Silent: a malformed proof has no usable public key.
    return undefined
  }
}

/** A public key someone sent, when it is a P-256 key and nothing more. Anything else, a private half included, is not one. */
export function publicJwk(value: unknown): PublicJwk | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { kty, crv, x, y, d } = value as Record<string, unknown>
  if (kty !== 'EC' || crv !== P256 || d !== undefined) return undefined
  if (!isCurveShare(x) || !isCurveShare(y)) return undefined
  return { kty, crv, x, y }
}

export function encryptionPublicJwk(value: unknown): EncryptionPublicJwk | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { kty, crv, x, d } = value as Record<string, unknown>
  if (kty !== 'OKP' || crv !== X25519_JWK_CURVE || d !== undefined) return undefined
  if (!isCurveShare(x) || Buffer.from(x, 'base64url').toString('base64url') !== x) return undefined
  return { kty, crv, x }
}

/** What a computer signs its encryption key as, with its identity key, so the key can be checked on its own. */
export const ENCRYPTION_KEY_PROOF = 'perkos-encryption-key'

/** The first 64 bits of an encryption key's hash (RFC 7638), grouped like a computer's fingerprint. */
export function encryptionKeyFingerprint({ crv, kty, x }: EncryptionPublicJwk): string {
  const hex = createHash('sha256').update(JSON.stringify({ crv, kty, x })).digest().subarray(0, 8).toString('hex').toUpperCase()
  return [hex.slice(0, 4), hex.slice(4, 8), hex.slice(8, 12), hex.slice(12)].join('-')
}

/**
 * Why an offered encryption key was not taken: no identity key is pinned to check it with, its signature does not
 * check, or it came unsigned for a computer whose saved key was signed.
 */
export type EncryptionKeyRefusal = 'no-pinned-key' | 'bad-signature' | 'unsigned-after-signed'

/** An offered encryption key: taken (marked unsigned when it came with no signature), or refused with the reason. */
export type OfferedEncryptionKey = { key: EncryptionPublicJwk; unsigned?: true; refused?: undefined } | { key: EncryptionPublicJwk; refused: EncryptionKeyRefusal }

/**
 * The encryption key another computer advertised on a pinned link.
 * @param offered - the key it sent.
 * @param signature - its signature over the key, made with its identity key; older computers send none.
 * @param pinned - the identity key pinned for that computer.
 * @returns the key, marked unsigned when it came with no signature, or refused with the reason when its signature
 *   cannot be checked or does not check; undefined when it is no key.
 */
export function offeredEncryptionKey(offered: unknown, signature: unknown, pinned: PublicJwk | undefined): OfferedEncryptionKey | undefined {
  const key = encryptionPublicJwk(offered)
  if (key === undefined) return undefined
  // An older computer sends the key alone: the pinned link it came on is then its only check.
  if (signature == null) return { key, unsigned: true }
  if (pinned === undefined) return { key, refused: 'no-pinned-key' }
  return signedBy(signature, pinned, ENCRYPTION_KEY_PROOF)?.['x'] === key.x ? { key } : { key, refused: 'bad-signature' }
}

/**
 * How a saved encryption key record takes a key that passed its signature check.
 * Records saved before keys were signed carry neither marker and take any key, as before.
 * @returns 'refuse' for an unsigned key that differs from a saved signed one, 'keep' when nothing changes, else 'save'.
 */
export function takeEncryptionKey(saved: { encryptionKey?: EncryptionPublicJwk; encryptionKeySigned?: true; encryptionKeyUnsigned?: true }, offered: EncryptionPublicJwk, unsigned: boolean): 'refuse' | 'keep' | 'save' {
  const same = saved.encryptionKey?.x === offered.x
  // A signed key is never downgraded: an unsigned copy of it changes nothing and an unsigned new key is refused.
  if (unsigned && saved.encryptionKeySigned === true) return same ? 'keep' : 'refuse'
  return same && (unsigned ? saved.encryptionKeyUnsigned === true : saved.encryptionKeySigned === true) ? 'keep' : 'save'
}

/** A key's name (RFC 7638): its members in alphabetical order with no spaces, hashed. */
export const thumbprintOf = (jwk: PublicJwk): string => publicKeyHash(jwk).toString('base64url')

/** A replacement link key authorized by the current key for this renewal. */
export function renewedLinkKey(offered: unknown, proof: unknown, current: PublicJwk, challenge: string, peerId: string): PublicJwk | undefined {
  const key = publicJwk(offered)
  if (key === undefined) return undefined
  const next = thumbprintOf(key)
  if (next === thumbprintOf(current)) return undefined
  const claims = signedBy(proof, current, LINK_RENEW_PROOF)
  if (claims?.challenge !== challenge || claims.aud !== peerId || claims.next !== next) return undefined
  try {
    createPublicKey({ key, format: 'jwk' })
    return key
  } catch {
    return undefined
  }
}

/**
 * Read something a computer signed with its key.
 * @param token - a compact JWT.
 * @param jwk - the public key it must be signed with.
 * @param typ - the kind of statement it must say it is.
 * @returns what it says, or undefined when it is not that kind, or not signed by that key.
 */
export function signedBy(token: unknown, jwk: PublicJwk, typ: string): Record<string, unknown> | undefined {
  if (typeof token !== 'string' || token.length > LEGACY_PROOF_MAX_CHARS) return undefined
  const [head, body, signature, extra] = token.split('.')
  if (head === undefined || body === undefined || signature === undefined || extra !== undefined) return undefined
  try {
    const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8')) as Record<string, unknown>
    if (header['alg'] !== ES256 || header['typ'] !== typ) return undefined
    const good = verify('sha256', Buffer.from(`${head}.${body}`), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'))
    if (!good) return undefined
    const claims: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    return typeof claims === 'object' && claims !== null && !Array.isArray(claims) ? claims as Record<string, unknown> : undefined
  } catch {
    // Silent: a proof that cannot be decoded or verified is invalid.
    return undefined
  }
}

/** Both directions of a link pin the other computer's key in local storage. */
export function savedNodeLinks(dataDir: string): Map<string, { name?: string; key?: PublicJwk | null }> {
  const links = new Map<string, { name?: string; key?: PublicJwk | null }>()
  for (const [file, idField] of [['nodes.json', 'id'], ['devices.json', 'nodeId']] as const) {
    const records = readJson(join(dataDir, file), [])
    if (!Array.isArray(records)) continue
    for (const record of records) {
      if (typeof record !== 'object' || record === null) continue
      const id: unknown = record[idField]
      if (typeof id !== 'string') continue
      const link = links.get(id) ?? {}
      if (link.name === undefined && typeof record.name === 'string') link.name = record.name
      const key = publicJwk(record.key)
      if (link.key === undefined) link.key = key
      else if (link.key !== null && key !== undefined && thumbprintOf(link.key) !== thumbprintOf(key)) link.key = null
      links.set(id, link)
    }
  }
  return links
}

/** Prefer the pinned key. An unpinned author can only prove an id that is itself the hash of its key. */
export function verifiesOplogProof(proof: string, author: string, digest: string, pinned?: PublicJwk | null): boolean {
  const key = pinned === undefined ? proofKey(proof) : pinned
  return key != null && (pinned !== undefined || thumbprintOf(key) === author) && signedBy(proof, key, OPLOG_PROOF)?.['digest'] === digest
}

/** The request a proof is for. */
export interface ProofFor {
  method: string
  /** The address asked, as the service knows itself. A query or a fragment is left out, as the standard says. */
  url: string
  /** The access token the request carries, when it carries one: the proof then names it. */
  accessToken?: string
  /**
   * Who the proof is for, when it is for another computer of the person: that computer's node id. A proof this
   * computer makes for one linked computer is then of no use at another, which would otherwise take it too.
   */
  for?: string
}

export interface LinkCredentials {
  token: string
  key?: NodeKey
  proposal?: { challenge: string; key: NodeKey; proof: string }
}

/** This computer's key: what proves a request came from it. */
export class NodeKey {
  /** The public half: what another computer checks this one's signatures with. */
  readonly jwk: PublicJwk
  /** The key's name (RFC 7638): what the service ties a session to. */
  readonly thumbprint: string

  constructor(private readonly privateKey: KeyObject) {
    const { x, y } = createPublicKey(privateKey).export({ format: 'jwk' })
    if (typeof x !== 'string' || typeof y !== 'string') throw new Error('This is not a P-256 key.')
    this.jwk = { kty: 'EC', crv: P256, x, y }
    this.thumbprint = thumbprintOf(this.jwk)
  }

  certificate(): ReturnType<typeof linkCertificate> {
    return linkCertificate(this.privateKey)
  }

  /** Make a fresh key for this link and authorize it with the current key. */
  renewLink(challenge: string, peerId: string): { key: NodeKey; proof: string } {
    const key = new NodeKey(generateKeyPairSync('ec', { namedCurve: P256 }).privateKey)
    return { key, proof: this.sign(LINK_RENEW_PROOF, { challenge, aud: peerId, next: key.thumbprint }) }
  }

  /** Reissue the same token for the same durable challenge without storing its plaintext at the issuer. */
  renewalToken(deviceId: string, challenge: string, key: PublicJwk): string {
    const { d } = this.privateKey.export({ format: 'jwk' })
    if (d === undefined) throw new Error('The issuer has no private key for link renewal.')
    return createHmac('sha256', Buffer.from(d, 'base64url'))
      .update(JSON.stringify([LINK_RENEW_PROOF, deviceId, challenge, thumbprintOf(key)])).digest('base64url')
  }

  /** Keep the current credentials and any prepared replacement key in one keychain entry. */
  static linkSecret({ token, key, proposal }: LinkCredentials): string {
    return JSON.stringify({ token, key: key?.privateKey.export({ format: 'jwk' }), proposal: proposal === undefined ? undefined : {
      challenge: proposal.challenge, proof: proposal.proof, key: proposal.key.privateKey.export({ format: 'jwk' }),
    } })
  }

  /** Include the key when a recipient can verify its hash against the author's id. */
  signOplogProof(author: string, digest: string): string {
    return this.sign(OPLOG_PROOF, { digest }, author === this.thumbprint)
  }

  /**
   * Sign a statement with this computer's key.
   * @param typ - the kind of statement, so it cannot be taken for another kind.
   * @param claims - what it says.
   * @param includeKey - include the public key for verifiers that can independently check its hash.
   * @returns a compact JWT.
   */
  sign(typ: string, claims: Record<string, unknown>, includeKey = false): string {
    const body = `${b64({ alg: ES256, typ, ...(includeKey ? { jwk: this.jwk } : {}) })}.${b64(claims)}`
    return `${body}.${sign('sha256', Buffer.from(body), { key: this.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
  }

  /**
   * Sign a proof for one request. Each call makes a new one: a proof is accepted once.
   * @param request - the request it goes with.
   * @returns the value of the `DPoP` header.
   */
  proof(request: ProofFor): string {
    const address = new URL(request.url)
    const body = `${b64({ alg: ES256, typ: 'dpop+jwt', jwk: this.jwk })}.${b64({
      htm: request.method,
      htu: `${address.origin}${address.pathname}`,
      jti: randomUUID(),
      iat: Math.floor(Date.now() / 1000),
      ...(request.accessToken === undefined ? {} : { ath: createHash('sha256').update(request.accessToken).digest('base64url') }),
      ...(request.for === undefined ? {} : { aud: request.for }),
    })}`
    return `${body}.${sign('sha256', Buffer.from(body), { key: this.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`
  }
}

/** Existing links may still keep just the token. */
export function readLinkSecret(secret: string): LinkCredentials {
  if (!secret.startsWith('{')) return { token: secret }
  const readKey = (key: JsonWebKey): NodeKey => {
    if (key?.kty !== 'EC' || key.crv !== P256) throw new Error('Invalid link credentials.')
    return new NodeKey(createPrivateKey({ key, format: 'jwk' }))
  }
  try {
    const { token, key, proposal } = JSON.parse(secret)
    if (typeof token !== 'string' || token === '') throw new Error('Invalid link credentials.')
    const current: LinkCredentials = { token, key: key === undefined ? undefined : readKey(key) }
    if (typeof proposal?.challenge === 'string' && typeof proposal.proof === 'string') {
      try {
        current.proposal = { challenge: proposal.challenge, key: readKey(proposal.key), proof: proposal.proof }
      } catch { /* The active credentials can still open the link. */ }
    }
    return current
  } catch {
    // A parser or key import error may include part of the saved secret.
    throw new Error('Invalid link credentials.')
  }
}

/**
 * This computer's key, from the keychain.
 * @param secrets - the keychain.
 * @param make - make one when there is none.
 * @param log - the journal that records successful key creation.
 * @returns the key, or undefined when there is none and none was asked for, or the keychain cannot keep one.
 */
export async function nodeKey(secrets: KeyStore, make: boolean, log?: Pick<Log, 'write'>): Promise<NodeKey | undefined> {
  return signingKey(secrets, make, key => {
    log?.write('info', 'node.key_created', { data: { fingerprint: nodeFingerprint(key.jwk) } })
  })
}

const signingKey = keyLoader('account/node-key', privateKey => new NodeKey(privateKey),
  () => generateKeyPairSync('ec', { namedCurve: P256 }).privateKey)

/** This computer's separate key for receiving encrypted data. Only its JWK is shared with peers. */
export const nodeEncryptionKey = (secrets: KeyStore, make: boolean) => encryptionKey(secrets, make)

declare const sealedNodeFrame: unique symbol
export type SealedNodeFrame = Uint8Array & { readonly [sealedNodeFrame]: true }

const nodeFrameSuite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm(),
})

/** A fresh HPKE authenticated context for each frame. The wire carries enc followed by the ciphertext and tag. */
export async function sealNodeFrame(frame: Uint8Array, sender: KeyObject, recipient: EncryptionPublicJwk, info: Uint8Array, aad: Uint8Array): Promise<SealedNodeFrame> {
  const [senderKey, recipientPublicKey] = await Promise.all([
    nodeFrameSuite.kem.importKey('jwk', sender.export({ format: 'jwk' }), false),
    nodeFrameSuite.kem.importKey('jwk', recipient, true),
  ])
  const { enc, ct } = await nodeFrameSuite.seal({ senderKey, recipientPublicKey, info }, frame, aad)
  const wire = new Uint8Array(enc.byteLength + ct.byteLength)
  wire.set(new Uint8Array(enc))
  wire.set(new Uint8Array(ct), enc.byteLength)
  return wire as SealedNodeFrame
}

export async function openNodeFrame(wire: Uint8Array, recipient: KeyObject, sender: EncryptionPublicJwk, info: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  const encSize = nodeFrameSuite.kem.encSize
  if (wire.byteLength < encSize + nodeFrameSuite.aead.tagSize) throw new Error('Invalid sealed node frame.')
  try {
    const [recipientKey, senderPublicKey] = await Promise.all([
      nodeFrameSuite.kem.importKey('jwk', recipient.export({ format: 'jwk' }), false),
      nodeFrameSuite.kem.importKey('jwk', sender, true),
    ])
    const enc = wire.subarray(0, encSize)
    return new Uint8Array(await nodeFrameSuite.open({ recipientKey, senderPublicKey, enc, info }, wire.subarray(encSize), aad))
  } catch {
    // Keep the payload and crypto details out of errors that can be logged.
    throw new Error('The sealed node frame could not be authenticated.')
  }
}

/** After explicit local confirmation, replace only identity keys that cannot be read. */
export async function recoverNodeKeys(secrets: KeyStore): Promise<void> {
  const identity = await signingKey(secrets, true, undefined, true)
  const encryption = await encryptionKey(secrets, true, undefined, true)
  if (identity === undefined || encryption === undefined) throw new Error('This computer could not keep new keys in its keychain.')
}

const encryptionKey = keyLoader('account/node-encryption-key', privateKey => {
  const jwk = encryptionPublicJwk(createPublicKey(privateKey).export({ format: 'jwk' }))
  if (jwk === undefined) throw new Error('This is not an X25519 key.')
  return { privateKey, jwk }
}, () => generateKeyPairSync(X25519).privateKey)

type KeyStore = Pick<Secrets, 'get' | 'set'> & Partial<Pick<Secrets, 'has'>>

function keyLoader<T>(ref: string, fromPrivateKey: (key: KeyObject) => T, generate: () => KeyObject) {
  const creating = new WeakMap<KeyStore, Promise<T | undefined>>()

  async function readOrCreate(secrets: KeyStore, make: boolean, created?: (key: T) => void, recover = false): Promise<T | undefined> {
    const kept = await secrets.get(ref)
    if (kept !== undefined) {
      try {
        return fromPrivateKey(createPrivateKey({ key: JSON.parse(kept), format: 'jwk' }))
      } catch {
        // Silent: an invalid stored key is replaced when a key is requested.
      }
    }
    if (!make || (!recover && kept === undefined && secrets.has?.(ref) === true)) return undefined
    const privateKey = generate()
    try {
      await secrets.set(ref, JSON.stringify(privateKey.export({ format: 'jwk' })))
    } catch {
      // Silent: only advertise keys that the keychain can keep.
      return undefined
    }
    const key = fromPrivateKey(privateKey)
    created?.(key)
    return key
  }

  return async (secrets: KeyStore, make: boolean, created?: (key: T) => void, recover = false): Promise<T | undefined> => {
    // Cordis can hand each caller a different proxy for the same keychain service.
    const store = (secrets as KeyStore & { [symbols.original]?: KeyStore })[symbols.original] ?? secrets
    const pending = creating.get(store)
    if (pending !== undefined) return pending
    if (!make) return readOrCreate(secrets, false)
    const creation = readOrCreate(secrets, true, created, recover)
    creating.set(store, creation)
    try {
      return await creation
    } finally {
      creating.delete(store)
    }
  }
}
