import { expect, it } from 'vitest'
import { encryptionPublicJwk } from '../src/main/core/node-key'
import { nodeFingerprint } from '../src/shared/key'

it('formats the canonical public key hash as four groups of four hex digits', () => {
  const key = { kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'B'.repeat(42) + 'A' } as const
  expect(nodeFingerprint(key)).toBe('4651-1FF1-74CB-B9AA')
  expect(nodeFingerprint({ y: key.y, x: key.x, crv: key.crv, kty: key.kty })).toBe(nodeFingerprint(key))
  expect(nodeFingerprint({ ...key, x: 'C'.repeat(42) + 'A' })).not.toBe(nodeFingerprint(key))
})

it('reads only canonical X25519 public keys from a peer', () => {
  const key = { kty: 'OKP', crv: 'X25519', x: 'A'.repeat(42) + 'E' }
  expect(encryptionPublicJwk({ ...key, kid: 'peer' })).toEqual(key)
  for (const offered of [undefined, { ...key, d: key.x }, { ...key, crv: 'Ed25519' },
    { ...key, x: `${key.x}=` }, { ...key, x: 'A'.repeat(42) + 'F' }]) {
    expect(encryptionPublicJwk(offered)).toBeUndefined()
  }
})
