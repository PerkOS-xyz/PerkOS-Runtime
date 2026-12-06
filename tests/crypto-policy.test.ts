import { describe, expect, it } from 'vitest'
import { hasMlDsaSignatureSize, readMlDsaPublicJwk } from '../src/main/core/crypto-policy'

describe('ML-DSA encoding policy', () => {
  it.each([
    ['ML-DSA-44', 1312, 2420],
    ['ML-DSA-65', 1952, 3309],
    ['ML-DSA-87', 2592, 4627],
  ] as const)('accepts RFC 9964 lengths for %s', (alg, keyBytes, signatureBytes) => {
    const jwk = { kty: 'AKP', alg, pub: Buffer.alloc(keyBytes).toString('base64url') }
    const signature = Buffer.alloc(signatureBytes).toString('base64url')
    expect(readMlDsaPublicJwk(jwk)).toEqual(jwk)
    expect(hasMlDsaSignatureSize(alg, signature)).toBe(true)
    expect(readMlDsaPublicJwk({ ...jwk, pub: Buffer.alloc(keyBytes - 1).toString('base64url') })).toBeUndefined()
    expect(hasMlDsaSignatureSize(alg, Buffer.alloc(signatureBytes + 1).toString('base64url'))).toBe(false)
  })

  it('refuses a private seed, an unknown algorithm and noncanonical base64url', () => {
    const jwk = { kty: 'AKP', alg: 'ML-DSA-44', pub: Buffer.alloc(1312).toString('base64url') }
    expect(readMlDsaPublicJwk({ ...jwk, priv: Buffer.alloc(32).toString('base64url') })).toBeUndefined()
    expect(readMlDsaPublicJwk({ ...jwk, alg: 'toString' })).toBeUndefined()
    expect(readMlDsaPublicJwk({ ...jwk, pub: jwk.pub.slice(0, -1) + 'B' })).toBeUndefined()
    expect(hasMlDsaSignatureSize('ML-DSA-65', Buffer.alloc(3309).toString('base64url') + '=')).toBe(false)
  })
})
