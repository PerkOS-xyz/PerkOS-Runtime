import { createHash } from 'node:crypto'

export interface PublicJwk { kty: 'EC'; crv: 'P-256'; x: string; y: string }

/** SHA-256 of the canonical public key (RFC 7638). */
export function publicKeyHash({ crv, kty, x, y }: PublicJwk): Buffer {
  return createHash('sha256').update(JSON.stringify({ crv, kty, x, y })).digest()
}

/** The first 64 bits of the public key hash, grouped for reading aloud. */
export function nodeFingerprint(key: PublicJwk): string {
  const hex = publicKeyHash(key).subarray(0, 8).toString('hex').toUpperCase()
  return [hex.slice(0, 4), hex.slice(4, 8), hex.slice(8, 12), hex.slice(12)].join('-')
}
