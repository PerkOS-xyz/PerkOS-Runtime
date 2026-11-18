import type { ReviewRecord } from './contract'

export function validDigest(value: unknown): value is NonNullable<ReviewRecord['covers']> {
  if (typeof value !== 'object' || value === null || !('chars' in value) || !('sha' in value)) return false
  const { chars, sha } = value
  return typeof chars === 'number' && Number.isInteger(chars) && chars > 0 && chars <= 2 * 1024 * 1024
    && typeof sha === 'string' && sha.length === 64 && /^[0-9a-f]+$/.test(sha)
}

export function coverage(review: { covers?: unknown; read?: unknown }): 'legacy' | 'proved' | 'unproved' {
  const { covers, read } = review
  if (covers === undefined) return 'legacy'
  return validDigest(covers) && validDigest(read) && covers.chars === read.chars && covers.sha === read.sha
    ? 'proved' : 'unproved'
}
