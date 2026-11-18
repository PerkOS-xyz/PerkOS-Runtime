import { expect, it } from 'vitest'
import { coverage, validDigest } from '../src/shared/review-coverage'

const digest = { chars: 60_000, sha: 'a1'.repeat(32) }

it('distinguishes legacy records, matching digests and unproved coverage', () => {
  expect(coverage({})).toBe('legacy')
  expect(coverage({ covers: digest, read: { ...digest } })).toBe('proved')
  expect(coverage({ covers: digest })).toBe('unproved')
  expect(coverage({ covers: null, read: digest })).toBe('unproved')
  expect(coverage({ covers: digest, read: { ...digest, chars: 1 } })).toBe('unproved')
  expect(coverage({ covers: digest, read: { ...digest, sha: 'b'.repeat(64) } })).toBe('unproved')
})

it.each([0, 1e9, -1, NaN, '60000', 1.5, Infinity, undefined])('rejects an invalid length (%s)', chars => {
  expect(validDigest({ ...digest, chars })).toBe(false)
})

it.each(['a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64)])('rejects an invalid SHA (%s)', sha => {
  expect(validDigest({ ...digest, sha })).toBe(false)
})

it('accepts both inclusive length bounds', () => {
  for (const chars of [1, 2 * 1024 * 1024]) expect(validDigest({ ...digest, chars })).toBe(true)
})
