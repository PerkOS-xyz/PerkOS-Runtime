// Frozen pairing implementation for mixed-version tests.
import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { KEY_CHANGED, publicJwk, signedBy, thumbprintOf, type NodeKey } from '../../src/main/core/node-key'
import { nodeFingerprint } from '../../src/shared/key'
import { validTlsPort } from '../../src/main/core/link-tls'

const PROOF = 'perkos-computer-link-v1+jwt'
const bytes = (value: unknown): Buffer => Buffer.from(JSON.stringify(value))
const digest = (value: unknown): string => createHash('sha256').update(bytes(value)).digest('base64url')
const invalid = 'This computer could not verify the link exchange.'

export function sameSecret(expected: string, received: unknown): boolean {
  const candidate = typeof received === 'string' ? Buffer.from(received) : Buffer.alloc(0)
  const secret = Buffer.from(expected)
  return timingSafeEqual(secret, candidate.length === secret.length ? candidate : Buffer.alloc(secret.length))
    && candidate.length === secret.length
}

function ephemeral() {
  const { privateKey, publicKey } = generateKeyPairSync('x25519')
  return { privateKey, share: publicKey.export({ format: 'jwk' }).x! }
}

export class LinkChannel {
  readonly check: string
  readonly poll: string
  private readonly key: Buffer

  constructor(own: ReturnType<typeof ephemeral>, peer: unknown, transcript: unknown) {
    if (typeof peer !== 'string' || !/^[\w-]{43}$/.test(peer)) throw new Error(invalid)
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: peer }, format: 'jwk' })
    const shared = diffieHellman({ privateKey: own.privateKey, publicKey })
    const material = Buffer.from(hkdfSync('sha256', shared, Buffer.from(digest(transcript)), Buffer.from(PROOF), 68))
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
  const opening = randomBytes(32).toString('base64url')
  const commitment = digest([own.share, opening])
  return {
    hello: { key: key.jwk, commitment, proof: key.sign(PROOF, { commitment }) },
    finish(answer: Record<string, unknown>, payload: unknown, fingerprint?: string) {
      const peer = publicJwk(answer.key)
      if (peer === undefined) throw new Error(invalid)
      if (fingerprint !== undefined && nodeFingerprint(peer) !== fingerprint) throw new Error(KEY_CHANGED)
      const transcript = [commitment, key.thumbprint, thumbprintOf(peer), answer.id, answer.share]
      const hash = digest(transcript)
      const claims = signedBy(answer.proof, peer, PROOF)
      if (typeof answer.id !== 'string' || claims?.answer !== hash) throw new Error(invalid)
      const channel = new LinkChannel(own, answer.share, transcript)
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
  if (peer === undefined || typeof commitment !== 'string' || !/^[\w-]{43}$/.test(commitment)
    || signedBy(hello.proof, peer, PROOF)?.commitment !== commitment) throw new Error(invalid)
  const own = ephemeral()
  const transcript = [commitment, thumbprintOf(peer), key.thumbprint, id, own.share]
  const hash = digest(transcript)
  return {
    peer,
    answer: { id, key: key.jwk, share: own.share, proof: key.sign(PROOF, { answer: hash, tlsPort }) },
    finish(reveal: Record<string, unknown>) {
      const { share, opening, encrypted, proof } = reveal
      if (reveal.id !== id || digest([share, opening]) !== commitment || signedBy(proof, peer, PROOF)?.reveal !== digest([hash, share, opening, encrypted])) throw new Error(invalid)
      const channel = new LinkChannel(own, share, transcript)
      return { channel, payload: objectOf(channel.open('request', encrypted)) }
    },
  }
}

export function objectOf(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(invalid)
  return value as Record<string, unknown>
}
