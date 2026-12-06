import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { X25519, X25519_JWK_CURVE, isCurveShare } from './crypto-policy'
import { KEY_CHANGED, publicJwk, signedBy, thumbprintOf, type NodeKey } from './node-key'
import { nodeFingerprint } from '../../shared/key'
import { validTlsPort } from './link-tls'
import { decapsulate, encapsulate } from 'node:crypto'

const PROOF = 'perkos-computer-link-v1+jwt'
const HYBRID_CONTEXT = 'perkos-computer-link-v2'
const V1_RETIREMENT = Date.parse('2027-06-01T00:00:00Z')
const KEM = 'ml-kem-768'
const KEM_PUBLIC_BYTES = 1184
const KEM_CIPHERTEXT_BYTES = 1088
const bytes = (value: unknown): Buffer => Buffer.from(JSON.stringify(value))
const digest = (value: unknown): string => createHash('sha256').update(bytes(value)).digest('base64url')
const invalid = 'This computer could not verify the link exchange.'

function pairingVersion(wireVersion: unknown, signedVersion: unknown, kemValue: unknown): 'v1' | 'v2' {
  if (wireVersion === 'v2' && signedVersion === 'v2') return 'v2'
  if (wireVersion !== undefined || signedVersion !== undefined || kemValue !== undefined) throw new Error(invalid)
  if (Date.now() >= V1_RETIREMENT) throw new Error('Update the other computer before pairing. Version 1 pairing retired on 2027-06-01.')
  return 'v1'
}

function kemBytes(value: unknown, length: number): Buffer {
  if (typeof value !== 'string' || value.length !== Math.ceil(length * 4 / 3)) throw new Error(invalid)
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.toString('base64url') !== value) throw new Error(invalid)
  return bytes
}

export function sameSecret(expected: string, received: unknown): boolean {
  const candidate = typeof received === 'string' ? Buffer.from(received) : Buffer.alloc(0)
  const secret = Buffer.from(expected)
  return timingSafeEqual(secret, candidate.length === secret.length ? candidate : Buffer.alloc(secret.length))
    && candidate.length === secret.length
}

function ephemeral() {
  const { privateKey, publicKey } = generateKeyPairSync(X25519)
  return { privateKey, share: publicKey.export({ format: 'jwk' }).x! }
}

class HybridTranscript {
  constructor(readonly fields: unknown[], readonly kemSecret: Buffer) {}
}

export class LinkChannel {
  readonly check: string
  readonly poll: string
  readonly version: 'v1' | 'v2'
  private readonly key: Buffer

  constructor(own: ReturnType<typeof ephemeral>, peer: unknown, transcript: unknown) {
    if (!isCurveShare(peer)) throw new Error(invalid)
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: X25519_JWK_CURVE, x: peer }, format: 'jwk' })
    const shared = diffieHellman({ privateKey: own.privateKey, publicKey })
    const hybrid = transcript instanceof HybridTranscript ? transcript : undefined
    this.version = hybrid === undefined ? 'v1' : 'v2'
    const input = hybrid === undefined ? shared : Buffer.concat([hybrid.kemSecret, shared])
    const context = hybrid === undefined ? PROOF : HYBRID_CONTEXT
    const binding = digest(hybrid === undefined ? transcript : hybrid.fields)
    const material = Buffer.from(hkdfSync('sha256', input, Buffer.from(binding), Buffer.from(context), 68))
    this.key = material.subarray(0, 32)
    this.poll = material.subarray(32, 64).toString('base64url')
    this.check = String(material.readUInt32BE(64) % 1_000_000).padStart(6, '0')
  }

  seal(purpose: 'request' | 'waiting' | 'grant', value: unknown): string {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce).setAAD(Buffer.from(purpose))
    const encrypted = Buffer.concat([cipher.update(bytes(value)), cipher.final()])
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url')
  }

  open(purpose: 'request' | 'waiting' | 'grant', value: unknown): unknown {
    if (typeof value !== 'string') throw new Error(invalid)
    const sealed = Buffer.from(value, 'base64url')
    const decipher = createDecipheriv('aes-256-gcm', this.key, sealed.subarray(0, 12))
      .setAAD(Buffer.from(purpose)).setAuthTag(sealed.subarray(12, 28))
    return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString())
  }
}

/** Commit to the joiner's ephemeral share and a fresh opening before seeing the other share. */
export function startExchange(key: NodeKey) {
  const own = ephemeral()
  const kem = generateKeyPairSync(KEM)
  const kemPublic = kem.publicKey.export({ format: 'raw-public' }).toString('base64url')
  const opening = randomBytes(32).toString('base64url')
  const commitment = digest([own.share, opening])
  return {
    hello: {
      key: key.jwk, commitment, version: 'v2', kemPublic,
      proof: key.sign(PROOF, { commitment, version: 'v2', kem: digest(kemPublic) }),
    },
    finish(answer: Record<string, unknown>, payload: unknown, fingerprint?: string) {
      const peer = publicJwk(answer.key)
      if (peer === undefined) throw new Error(invalid)
      if (fingerprint !== undefined && nodeFingerprint(peer) !== fingerprint) throw new Error(KEY_CHANGED)
      const claims = signedBy(answer.proof, peer, PROOF)
      if (claims === undefined || typeof answer.id !== 'string') throw new Error(invalid)
      const version = pairingVersion(answer.version, claims.version, answer.kemCiphertext)
      const transcript = [commitment, key.thumbprint, thumbprintOf(peer), answer.id, answer.share]
      if (version === 'v2') transcript.push(version, kemPublic, answer.kemCiphertext)
      const hash = digest(transcript)
      if (claims.answer !== hash) throw new Error(invalid)
      const kemSecret = version === 'v2' ? decapsulate(kem.privateKey, kemBytes(answer.kemCiphertext, KEM_CIPHERTEXT_BYTES)) : undefined
      const channel = new LinkChannel(own, answer.share, kemSecret === undefined ? transcript : new HybridTranscript(transcript, kemSecret))
      const encrypted = channel.seal('request', payload)
      return {
        channel, peer, tlsPort: validTlsPort(claims.tlsPort) ? claims.tlsPort : undefined,
        reveal: { id: answer.id, share: own.share, opening, encrypted, proof: key.sign(PROOF, { reveal: digest([hash, own.share, opening, encrypted]) }) },
      }
    },
  }
}

export function answerExchange(key: NodeKey, id: string, hello: Record<string, unknown>, tlsPort?: number) {
  const peer = publicJwk(hello.key)
  const commitment = hello.commitment
  if (peer === undefined || typeof commitment !== 'string' || !/^[\w-]{43}$/.test(commitment)) throw new Error(invalid)
  const claims = signedBy(hello.proof, peer, PROOF)
  if (claims?.commitment !== commitment) throw new Error(invalid)
  const version = pairingVersion(hello.version, claims.version, hello.kemPublic)
  const hybrid = version === 'v2' ? answerKem(hello.kemPublic, claims.kem) : undefined
  const own = ephemeral()
  const transcript = [commitment, thumbprintOf(peer), key.thumbprint, id, own.share]
  if (hybrid !== undefined) transcript.push(version, hybrid.publicShare, hybrid.ciphertext)
  const hash = digest(transcript)
  return {
    peer,
    answer: {
      id, key: key.jwk, share: own.share,
      ...(hybrid === undefined ? {} : { version, kemCiphertext: hybrid.ciphertext }),
      proof: key.sign(PROOF, { answer: hash, tlsPort, ...(hybrid === undefined ? {} : { version }) }),
    },
    finish(reveal: Record<string, unknown>) {
      const { share, opening, encrypted, proof } = reveal
      if (reveal.id !== id || digest([share, opening]) !== commitment || signedBy(proof, peer, PROOF)?.reveal !== digest([hash, share, opening, encrypted])) throw new Error(invalid)
      const channel = new LinkChannel(own, share, hybrid === undefined ? transcript : new HybridTranscript(transcript, hybrid.secret))
      return { channel, payload: objectOf(channel.open('request', encrypted)) }
    },
  }
}

function answerKem(publicShare: unknown, signedShare: unknown) {
  const bytes = kemBytes(publicShare, KEM_PUBLIC_BYTES)
  if (digest(publicShare) !== signedShare) throw new Error(invalid)
  const key = createPublicKey({ key: bytes, format: 'raw-public', asymmetricKeyType: KEM })
  const { sharedKey, ciphertext } = encapsulate(key)
  return { publicShare: publicShare as string, ciphertext: ciphertext.toString('base64url'), secret: sharedKey }
}

export function objectOf(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(invalid)
  return value as Record<string, unknown>
}
