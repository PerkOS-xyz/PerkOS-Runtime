import { generateKeyPairSync } from 'node:crypto'
import { expect, it } from 'vitest'
import { ENCRYPTION_KEY_PROOF, NodeKey, encryptionKeyFingerprint, encryptionPublicJwk, offeredEncryptionKey } from '../src/main/core/node-key'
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

it('takes an encryption key signed by the pinned identity key, and an unsigned one only as unsigned', () => {
  const identity = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const stranger = new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)
  const key = { kty: 'OKP', crv: 'X25519', x: 'A'.repeat(42) + 'E' } as const
  const other = { ...key, x: 'B'.repeat(42) + 'E' }
  expect(offeredEncryptionKey(key, identity.sign(ENCRYPTION_KEY_PROOF, { x: key.x }), identity.jwk)).toEqual({ key })
  expect(offeredEncryptionKey(key, undefined, identity.jwk)).toEqual({ key, unsigned: true })
  for (const signature of [stranger.sign(ENCRYPTION_KEY_PROOF, { x: key.x }), identity.sign(ENCRYPTION_KEY_PROOF, { x: other.x }),
    identity.sign('perkos-ticket+jwt', { x: key.x }), 'not-a-signature']) {
    expect(offeredEncryptionKey(key, signature, identity.jwk)).toBeUndefined()
  }
  expect(offeredEncryptionKey(key, identity.sign(ENCRYPTION_KEY_PROOF, { x: key.x }), undefined)).toBeUndefined()
  expect(encryptionKeyFingerprint(key)).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){3}$/)
  expect(encryptionKeyFingerprint(other)).not.toBe(encryptionKeyFingerprint(key))
})
