import { expect, it } from 'vitest'
import { nodeFingerprint } from '../src/shared/node-fingerprint'

it('formats the canonical public key hash as four groups of four hex digits', () => {
  const key = { kty: 'EC', crv: 'P-256', x: 'A'.repeat(43), y: 'B'.repeat(42) + 'A' } as const
  expect(nodeFingerprint(key)).toBe('4651-1FF1-74CB-B9AA')
  expect(nodeFingerprint({ y: key.y, x: key.x, crv: key.crv, kty: key.kty })).toBe(nodeFingerprint(key))
  expect(nodeFingerprint({ ...key, x: 'C'.repeat(42) + 'A' })).not.toBe(nodeFingerprint(key))
})
